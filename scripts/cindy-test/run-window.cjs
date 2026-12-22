const { app, powerMonitor } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve("artifacts/cindy-test");
const name = process.argv[2];
if (process.platform !== "win32" || !/^[a-z0-9-]{1,60}$/.test(name ?? "") ||
    !["--foreground", "--background"].includes(process.argv[3])) throw Error("EXPLICIT_DELIVERY_REQUIRED");
const directory = path.join(root, name);
const file = path.join(directory, "events.jsonl");
const note = entry => fs.appendFileSync(file, JSON.stringify({ at: Date.now(), ...entry }) + "\n");
const request = JSON.parse(fs.readFileSync(path.join(directory, "case.json"), "utf8").replace(/^\uFEFF/, ""));
if (request[process.argv[3].slice(2)] !== true) throw Error("DELIVERY_MISMATCH");
fs.writeFileSync(file, "", { flag: "wx" });
app.disableHardwareAcceleration();
app.setPath("userData", fs.mkdtempSync(path.join(app.getPath("temp"), "cindy-test-")));
app.whenReady().then(async () => {
  require("tsx/cjs");
  const { createComputerRuntime } = require("../../apps/desktop/src/main/mcp-integrations/computer.ts");
  const { createTerraFrames } = require("../../apps/desktop/src/main/cindy-test/terraFrames.ts");
  const { createStepSession } = require("../../apps/desktop/src/main/cindy-test/stepSession.ts");
  const { createWindowSampler } = require("../../apps/desktop/src/main/cindy-test/windowFrames.ts");
  const { runWindowCase } = await import("./window-runner.mjs");
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(request.item?.input?.control === 'gamepad' ? 600000 : 300000)]);
  const current = () => !signal.aborted && powerMonitor.getSystemIdleState(1) !== "locked";
  const runtime = createComputerRuntime({
    downloadEdition: "dev", getPath: key => app.getPath(key), powerMonitor,
    outboundFetch: fetch, resolveOutboundProxy: () => null,
    isSecureTarget: target => require("../../apps/desktop/src/main/input-handoff/macDriver.ts").isSecureInputTarget(target),
    assertInputAvailable() {
      if (!current()) throw Error("WINDOW_LOST");
    },
  });
  try {
    const result = await runWindowCase(request, {
      signal, runtime, directory, feed: createTerraFrames(current), createStepSession, onEvent: note,
      sampleWindow: createWindowSampler(request.windowId, signal, current),
    });
    note({ stage: "finished", ok: result.ok, ...(result.control === 'gamepad' ? { moves: result.steps.length } : { clicks: result.steps.length }), durationMs: result.durationMs,
      calls: result.calls, terra: result.realtime?.terra, report: result.report });
    return result.ok;
  } finally {
    controller.abort();
    await runtime.dispose();
  }
}).then(ok => app.exit(ok ? 0 : 1)).catch(error => {
  const code = error.code || error.message;
  note({ stage: "failed", code: /^[A-Z0-9_]{1,60}$/.test(code) ? code : "WINDOW_RUN_FAILED" });
  app.exit(1);
});
