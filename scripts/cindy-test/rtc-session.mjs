import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { assessAction } from "./runtime-policy.mjs";

const axes = new Map([["w", [0, 80]], ["s", [0, -80]], ["a", [-80, 0]], ["d", [80, 0]]]);
const failure = () => Error("WINDOW_RTC_INTERRUPTED");

function startWorker() {
  const python = fileURLToPath(new URL("../../artifacts/cindy-test/rtc-env/Scripts/python.exe", import.meta.url));
  if (process.platform !== "win32" || !existsSync(python)) throw Error("WINDOW_RTC_UNAVAILABLE");
  return spawn(python, ["-I", "-B", "-u", fileURLToPath(new URL("./rtc_worker.py", import.meta.url))],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
}

export async function runRtcSession(o, { signal, signalSkydive, check, latest, pad, setPending, onMove }, start = startWorker) {
  if (typeof signalSkydive !== "function" || o.control !== "gamepad" || o.target !== "window" ||
      o.reviewMode !== "visual" || !o.tracking || !Number.isSafeInteger(o.count) || o.count < 1 || o.count > 100 ||
      !o.rules?.actWhen || !o.rules.stopWhen || !o.rules.passWhen ||
      assessAction(o, { label: o.goal, observation: o.rules.actWhen }, "routine") !== "direct")
    throw Error("WINDOW_RTC_INVALID_CASE");
  await check();
  signal.throwIfAborted();
  const worker = start();
  const lines = createInterface({ input: worker.stdout });
  const controller = new AbortController();
  const active = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(35000)]);
  const frames = new Map();
  let closed = false, negotiating = false, ready = false, moving = false, busy = false;
  let last = -1, moved = 0, previous = -1, neutralTimer, started, position, frameCount = 0;
  function finishMovement() {
    if (!moving) return;
    moving = false;
    setPending(false);
    onMove(...position, Math.round(performance.now() - started));
  }
  async function neutral() {
    clearTimeout(neutralTimer);
    if (!moving) return;
    await pad.steer(0, 0);
    finishMovement();
  }
  function send(value) {
    if (!closed && !active.aborted) worker.stdin.write(JSON.stringify(value) + "\n");
  }
  async function request({ id, type, offer, action, frameId }) {
    if (closed || !Number.isSafeInteger(id) || id <= last) throw failure();
    last = id;
    if (type === "signal") {
      if (negotiating || !offer?.sdp || typeof offer.sdp !== "string" || offer.sdp.length > 1048576) throw failure();
      negotiating = true;
      await check();
      active.throwIfAborted();
      const answer = await signalSkydive(offer, active);
      if (typeof answer?.sdp !== "string" || !answer.sdp || answer.sdp.length > 1048576) throw failure();
      await check();
      ready = true;
      send({ id, value: { sdp: answer.sdp, accepted_actions: answer.accepted_actions ?? [], session_id: answer.session_id ?? null } });
      return;
    }
    if (type === "frame" && ready) {
      await check();
      active.throwIfAborted();
      const { raw, at } = latest();
      const ageMs = Math.ceil(performance.now() - at);
      if (!Buffer.isBuffer(raw) || raw.length > 2097152 || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 300) throw failure();
      frames.set(id, at);
      frameCount++;
      if (frames.size > 64) frames.delete(frames.keys().next().value);
      send({ id, value: { jpeg: raw.toString("base64"), ageMs } });
      return;
    }
    if (type !== "apply" || busy) throw failure();
    busy = true;
    try {
      if (action === "stop") await neutral();
      else {
        if (!ready || !axes.has(action) || moved >= o.count || !frames.has(frameId)) throw failure();
        await check();
        active.throwIfAborted();
        const at = frames.get(frameId);
        const ttl = Math.min(120, at + 300 - performance.now());
        if (at <= previous || ttl <= 0) throw failure();
        previous = at;
        clearTimeout(neutralTimer);
        finishMovement();
        position = axes.get(action);
        started = performance.now();
        moving = true;
        setPending(true);
        neutralTimer = setTimeout(() => controller.abort(failure()), Math.ceil(ttl) + 45);
        await pad.steer(...position);
        active.throwIfAborted();
        moved++;
      }
      send({ id, value: true });
    } finally { busy = false; }
  }
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => { controller.abort(failure()); reject(failure()); };
      const abort = () => reject(active.reason);
      active.addEventListener("abort", abort, { once: true });
      if (active.aborted) return abort();
      worker.once("error", fail);
      worker.once("close", fail);
      worker.stdin.on("error", fail);
      worker.stdout.on("error", fail);
      lines.on("line", line => {
        if (closed || active.aborted) return;
        if (line.length > 1200000) return fail();
        let message;
        try { message = JSON.parse(line); } catch { return fail(); }
        if (message?.type === "result") {
          const stats = message.stats;
          if (busy || moving || !ready || !stats || !Number.isSafeInteger(stats.frames) || stats.frames > frameCount ||
              !Number.isSafeInteger(stats.encoded) || stats.encoded < 0 || stats.encoded > stats.frames ||
              stats.applied !== moved || !Number.isSafeInteger(stats.skipped) || stats.skipped < 0 ||
              !Number.isSafeInteger(stats.maxAgeMs) || stats.maxAgeMs < 0 ||
              !["stop", "stale", "ended", "cancelled", "source-ended", "failed", "invalid"].includes(stats.reason)) return fail();
          closed = true;
          const { frames, encoded, applied, skipped, maxAgeMs, reason } = stats;
          return resolve({ frames, encoded, applied, skipped, maxAgeMs, reason });
        }
        if (message?.type === "error") return fail();
        request(message).catch(fail);
      });
      send({ instruction: JSON.stringify({ goal: o.goal, rules: o.rules, maxMoves: o.count }) });
    });
  } finally {
    closed = true;
    controller.abort();
    lines.close();
    worker.stdin.end();
    if (worker.exitCode == null) worker.kill();
    try { await neutral(); } catch { await pad.close(); throw failure(); }
  }
}
