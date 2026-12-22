import { streaming } from "./pump.mjs";
import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { models, run, sharp, validate, isolationError, unsupportedBackground } from "./engine.mjs";
import { openPage } from "./browser.mjs";
import * as windows from "./windows.mjs";
import { openCuaWindow } from "./cua-window.mjs";
import * as mac from "./mac.mjs";
import { listVMs, openVM } from "./isolated.mjs";
import { listDevices, openDevice } from "./android.mjs";
import { writeReport } from "./report.mjs";
import { videoWindow } from "./realtime.mjs";

const root = resolve("artifacts/cindy-test");
const desktop = process.platform === "darwin" ? mac : windows;
export async function listTargets(target) {
  if (target === 'window') return desktop.listWindows();
  if (target === 'vm') return listVMs();
  if (target === 'android') return listDevices();
  throw Error('INVALID_TARGET');
}
export async function waitForForeground(id, signal, bind = windows.openCuaGuard) {
  signal.throwIfAborted();
  const opening = bind(id);
  let guard, cancel;
  const interrupted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    guard = await Promise.race([opening, interrupted]);
    for (;;) {
      signal.throwIfAborted();
      const front = await Promise.race([guard.check(), interrupted]);
      signal.throwIfAborted();
      if (front === true) return;
      if (front !== false) throw Error("WINDOW_LOST");
      await delay(100, undefined, { signal });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (guard) await guard.close();
    else void opening.then(late => late.close()).catch(() => {});
  }
}
async function execute(o, signal, save, invoke, cua, foreground, options = {}) {
  if (o.control === "gamepad") {
    if (!foreground || process.platform !== "win32" || !invoke || o.baseline || o.target !== "window")
      throw Error("WINDOW_GAMEPAD_FOREGROUND");
    const { runNavigation } = await import("./navigation.mjs");
    return runNavigation(o, signal, save, invoke, options);
  }
  if (foreground && (!cua || !invoke || o.target !== "window" || o.baseline || process.platform !== "win32"))
    throw Error("WINDOW_FOREGROUND_UNAVAILABLE");
  const raw = await (o.target === "window"
    ? cua && process.platform === "win32"
      ? openCuaWindow(o.id, signal, cua, undefined, foreground ? "foreground" : "background", foreground?.stepKeys)
      : desktop.openWindow(o.id)
    : o.target === "vm"
      ? openVM(o.id, signal)
      : o.target === "android"
        ? openDevice(o.id, signal)
        : openPage(o, signal));
  const holdMs = foreground?.holdMs;
  if (holdMs !== undefined) {
    const click = raw.click;
    raw.click = (x, y) => click(x, y, holdMs);
  }
  let env = raw, video;
  try {
    const serial = (options.serial === true || foreground?.stepKeys || foreground?.sceneClicks) && cua && o.target === "window" && !o.baseline;
    if (serial) {
      env = { ...raw, captureMotionSample: raw.capture, recheckStaleFrame: true,
        sceneClicks: foreground?.sceneClicks === true, motionReview: foreground?.motionReview === true,
        animatedTab: foreground?.keyOnly === "Tab" && o.count <= 2 };
    } else if (o.reviewMode && !o.baseline && cua && o.target === "window" && process.platform === "win32") {
      video = await windows.openVideoSampler(o.id, signal, !!foreground);
      env = await videoWindow(raw, video?.sample ?? options.sampleWindow, signal) ?? raw;
    }
    if (!serial && !env.subscribe) env = streaming(env, signal);
    const result = await run(env, o, signal, save, invoke, options.pushFrame);
    if (result.realtime && options.terra) {
      result.realtime.terra = { ...options.terra };
      result.realtime.forwarded = options.terra.accepted;
    }
    return result;
  } finally {
    video?.close();
    await env.close();
  }
}

export async function testTarget(input, signal, options = {}) {
  const { invoke, directory = root } = options;
  const o = validate(input, !!invoke);
  delete o.baseline;
  const binding = createHash("sha256")
    .update(JSON.stringify([o.target, o.id, o.url]))
    .digest("hex");
  if (input.replay) {
    if (!/^[a-f0-9-]{36}$/.test(input.replay)) throw Error("记录无效");
    const base = join(directory, input.replay);
    const previous = JSON.parse(
      await readFile(join(base, "result.json"), "utf8"),
    );
    if (
      previous.binding !== binding ||
      !previous.ok ||
      !previous.steps.length ||
      previous.steps.length > 100
    )
      throw Error("仅可回归原目标");
    o.model = undefined;
    o.count = previous.steps.length;
    o.baseline = {
      steps: previous.steps,
      frame: (i) => readFile(join(base, i + ".jpg")),
    };
  }
  if (o.model && !(await models()).includes(o.model)) throw Error("模型不可用");
  const id = randomUUID(),
    dir = join(directory, id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let frames = 0;
  const started = performance.now();
  const result = await execute(o, signal, async (frame, i) => {
    if (frame[0] === 255) await writeFile(join(dir, i + ".jpg"), frame);
    else
      await sharp(frame)
        .jpeg({ quality: 90 })
        .toFile(join(dir, i + ".jpg"));
    if (typeof i === "number") frames = i + 1;
  }, invoke, options.cua, options.foreground, options).catch(error => {
    const reason = isolationError(error);
    if (o.target !== "window" || !reason) throw error;
    return { ok: false, reason, durationMs: Math.round(performance.now() - started),
      ...(!signal.aborted && !options.foreground && unsupportedBackground(error) ? { suggestForeground: true } : {}),
      p95Ms: 0, steps: [], framesObserved: 0 };
  });
  Object.assign(result, {
    frames,
    binding,
    target: o.target,
    report: "/reports/" + id + "/index.html",
    video: false,
  });
  if (
    !invoke && o.target === "bug" &&
    !signal.aborted &&
    !result.ok &&
    result.steps.length === 5
  ) {
    const retry = await execute(o, signal, () => {});
    result.reproduced =
      retry.steps.length === 5 && retry.reason === result.reason;
    if (result.reproduced) result.reason += "，重新开始后在第 5 次点击复现";
  }
  if (frames > 1 && !signal.aborted) {
    try {
      await promisify(execFile)(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-framerate",
          "4",
          "-i",
          "%d.jpg",
          "-vf",
          "pad=ceil(iw/2)*2:ceil(ih/2)*2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "video.mp4",
        ],
        { cwd: dir, windowsHide: true, timeout: 12000, signal },
      );
      result.video = true;
    } catch {}
  }
  await writeFile(join(dir, "result.json"), JSON.stringify(result, null, 2));
  await writeReport(dir, result);
  return result;
}

export function service() {
  let active;
  return createServer(async (req, res) => {
    const host = "127.0.0.1:" + req.socket.localPort;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    function json(data, status = 200) {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(data));
    }
    if (
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== "http://" + host) ||
      !["same-origin", "none", undefined].includes(
        req.headers["sec-fetch-site"],
      )
    )
      return json({}, 403);
    try {
      if (req.method === "GET") {
        if (req.url === "/windows") return json(await desktop.listWindows());
        if (req.url === "/vms") return json(await listVMs());
        if (req.url === "/devices") return json(await listDevices());
        if (req.url === "/models") return json(await models());
        const match = req.url.match(
          /^\/reports\/([a-f0-9-]{36})\/(index\.html|\d+\.jpg|result\.json|video\.mp4)$/,
        );
        if (!match && req.url !== "/") return json({}, 404);
        const data = await readFile(
          match
            ? join(root, match[1], match[2])
            : new URL("./index.html", import.meta.url),
        );
        res.setHeader(
          "Content-Type",
          { jpg: "image/jpeg", mp4: "video/mp4", json: "application/json" }[
            req.url.split(".").pop()
          ] ?? "text/html; charset=utf-8",
        );
        return res.end(data);
      }
      if (req.method !== "POST" || req.headers["x-cindy-test"] !== "1")
        return json({}, 403);
      if (req.url === "/stop") {
        active?.abort();
        return json({});
      }
      if (req.url !== "/run") return json({}, 404);
      let body = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        body += part;
        if (body.length > 8192) return json({}, 413);
      }
      if (active) return json({ error: "已有测试正在运行" }, 409);
      const controller = (active = new AbortController());
      res.on("close", () => controller.abort());
      try {
        json(
          await testTarget(
            JSON.parse(body),
            AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]),
          ),
        );
      } finally {
        active = undefined;
      }
    } catch (error) {
      json(
        {
          error:
            isolationError(error) ??
            "请检查目标、Chrome 或 Edge 安装、设备连接和本地模型状态。",
        },
        400,
      );
    }
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const server = service();
  server.listen(0, "127.0.0.1", () => {
    const url = "http://127.0.0.1:" + server.address().port;
    console.log("CindyTest   " + url);
  });
}
