import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runRtcSession } from "./rtc-session.mjs";
import { runNavigation } from "./navigation.mjs";
import { validate, sharp } from "./engine.mjs";

const o = validate({ target: "window", id: "1-2-3", windowTitle: "Simulation", goal: "Approach the landmark",
  control: "gamepad", tracking: true, execution: { model: "gpt-6.1-terra" }, count: 3,
  rules: { actWhen: "clear path", stopWhen: "obstructed", passWhen: "at the landmark" } }, true);
const proposal = { action: "target", left: 300, right: 400, top: 100, bottom: 340, footX: 495, footY: 858,
  risk: "routine", label: "landmark", observation: "clear path" };

function worker(mode) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    kill() { this.killed = true; } });
  const send = value => setImmediate(() => {
    if (!child.killed) child.stdout.write(JSON.stringify(value) + "\n");
  });
  child.stdin.on("data", line => {
    const { id, instruction, value } = JSON.parse(line);
    if (instruction) return send({ id: 1, type: "signal", offer: { sdp: "local-only" } });
    if (id === 1) {
      assert.deepEqual(value, { sdp: "answer", accepted_actions: [], session_id: null });
      return send({ id: 2, type: "frame" });
    }
    if (id === 2) {
      assert.ok(value.jpeg.length && value.ageMs < 300);
      return send({ id: 3, type: "apply", action: mode === "invalid" ? "click" : "w", frameId: mode === "unknown" ? 1 : 2 });
    }
    if (id === 3) {
      if (mode === "crash") return child.emit("close");
      if (mode === "hang") return;
      if (mode === "duplicate") return send({ id: 4, type: "apply", action: "a", frameId: 2 });
      return send({ id: 4, type: "apply", action: "stop" });
    }
    if (id === 4) send({ type: "result", stats: { frames: 1, encoded: 1, applied: 1, skipped: 0, maxAgeMs: 10,
      reason: "stop", privateInfo: "do not record" } });
  });
  return child;
}

const setup = mode => {
  const commands = [], controller = new AbortController();
  let checks = 0;
  const context = {
    signal: controller.signal, latest: () => ({ raw: Buffer.from("local"), at: performance.now() - (mode === "old" ? 501 : 1) }),
    signalSkydive: async () => ({ sdp: "answer", ignored: "not forwarded" }),
    async check() { if (++checks === 5 && mode === "blur") throw Error("WINDOW_FOCUS_CHANGED"); },
    pad: { async steer(...args) { commands.push(args); if (mode === "abort") controller.abort(); } },
    setPending() {}, onMove() {},
  };
  return { context, commands };
};

for (const mode of ["crash", "hang", "duplicate", "abort", "unknown", "invalid", "old", "blur"]) {
  test("fails closed and neutralizes on " + mode, { timeout: 2500 }, async () => {
    const { commands, context } = setup(mode);
    const child = worker(mode);
    await assert.rejects(runRtcSession(o, context, () => child));
    assert.equal(child.killed, true);
    assert.deepEqual(commands, ["unknown", "invalid", "old", "blur"].includes(mode) ? [] : [[0, 80], [0, 0]]);
  });
}

test("requires an authorized signaling function and respects observation-only cases", async () => {
  const { context } = setup();
  let started = false;
  const start = () => { started = true; };
  await assert.rejects(runRtcSession(o, { ...context, signalSkydive: undefined }, start), /INVALID_CASE/);
  await assert.rejects(runRtcSession({ ...o, goal: "仅观察" }, context, start), /INVALID_CASE/);
  assert.equal(started, false);
});

for (const mode of ["reached", "unchanged", "unconfirmed"]) {
  test("navigation requires motion and final evidence for " + mode, async () => {
    const [first, last] = await Promise.all(["#222", "#ddd"].map(background =>
      sharp({ create: { width: 640, height: 360, channels: 3, background } }).jpeg().toBuffer()));
    const events = [], commands = [];
    let scene = first, observed = 0;
    const result = await runNavigation(o, new AbortController().signal, async () => {},
      async () => JSON.stringify(++observed === 1 ? proposal :
        { action: mode === "unconfirmed" ? "stop" : "done", observation: "visible destination" }),
      { terra: { accepted: 0 }, signalSkydive: async () => ({ sdp: "answer" }) }, {
        interval: 3, settleMs: 1, startRtcWorker: () => worker("success"),
        bind: async () => ({ check: async () => true, close: () => events.push("guard") }),
        capture: async () => ({ preview: async () => scene, close: () => events.push("video") }),
        connect: async () => ({ signal: new AbortController().signal, close: () => events.push("pad"),
          async steer(...args) {
            commands.push(args);
            if (mode !== "unchanged") scene = last;
          },
        }),
      });
    assert.deepEqual(commands, [[0, 80], [0, 0]]);
    assert.deepEqual(events.sort(), ["guard", "pad", "video"]);
    assert.equal(result.realtime.rtc?.applied, 1);
    assert.ok(!("privateInfo" in result.realtime.rtc));
    assert.equal(result.ok, mode === "reached", JSON.stringify(result));
    assert.equal(observed, mode === "unchanged" ? 1 : 2);
    assert.equal(result.calls.decision, 0);
  });
}
