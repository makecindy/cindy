import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { navigationPython } from "./python-runtime.mjs";

function startWorker() {
  const python = navigationPython("capture");
  if (!python) throw Error("WINDOW_TRACKER_UNAVAILABLE");
  return spawn(python.executable, [...python.flags, "-u", fileURLToPath(new URL("./target_tracker.py", import.meta.url))],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
}

function validBox(box, integer) {
  return box && Object.keys(box).length === 4 && box.left < box.right && box.top < box.bottom &&
    [box.left, box.top, box.right, box.bottom].every(v =>
      (integer ? Number.isInteger(v) : Number.isFinite(v)) && v >= 0 && v <= 1000);
}

function validResult(value) {
  if (value?.ok === false) return typeof value.reason === "string" && /^[A-Z_]{1,40}$/.test(value.reason);
  return value?.ok === true && validBox(value.box, false) && Number.isFinite(value.confidence) &&
    value.confidence >= 0.61 && value.confidence <= 1 && Number.isFinite(value.scale) && value.scale > 0 &&
    Number.isInteger(value.points) && value.points >= 6;
}

export async function openTargetTracker(signal, start = startWorker) {
  signal.throwIfAborted();
  const worker = start();
  const input = createInterface({ input: worker.stdout });
  let current, closing, timer, exited = false, active = false;
  const exit = new Promise(resolve => worker.once("close", () => {
    exited = true;
    clearTimeout(timer);
    resolve();
    stop("WINDOW_TRACKER_UNAVAILABLE");
  }));
  const close = () => stop("WINDOW_CLOSED");
  function stop(reason) {
    if (closing) return closing;
    closing = exit;
    signal.removeEventListener("abort", close);
    current?.reject(Error(reason));
    if (!exited) {
      worker.stdin.end();
      timer = setTimeout(() => worker.kill(), 1000);
    }
    return closing;
  }
  function wait(ready) {
    signal.throwIfAborted();
    if (closing) throw Error("WINDOW_CLOSED");
    if (current) throw Error("WINDOW_BUSY");
    const timeout = setTimeout(() => stop("WINDOW_TRACKER_TIMEOUT"), ready ? 10000 : 1500);
    const deferred = Promise.withResolvers();
    current = { ...deferred, ready };
    return deferred.promise.finally(() => {
      clearTimeout(timeout);
      current = undefined;
    });
  }
  input.on("line", line => {
    if (closing) return;
    if (current && !current.done && line.length < 1024) {
      current.done = true;
      if (current.ready && line === "READY") return current.resolve();
      if (!current.ready) {
        try {
          const value = JSON.parse(line);
          if (validResult(value)) return current.resolve(value);
        } catch {}
      }
    }
    stop("WINDOW_PROTOCOL_ERROR");
  });
  for (const source of [worker, worker.stdin, worker.stdout, input])
    source.once("error", () => stop("WINDOW_TRACKER_UNAVAILABLE"));
  signal.addEventListener("abort", close, { once: true });
  async function send(jpeg, box, reset) {
    signal.throwIfAborted();
    if (closing) throw Error("WINDOW_CLOSED");
    if (current) throw Error("WINDOW_BUSY");
    if (!reset && !active) return { ok: false, reason: "NO_TARGET" };
    active = false;
    if (reset && !validBox(box, true)) return { ok: false, reason: "INVALID_BOX" };
    if (!Buffer.isBuffer(jpeg) || !jpeg.length || jpeg.length > 8 * 1024 * 1024)
      return { ok: false, reason: "INVALID_FRAME" };
    const result = wait(false);
    worker.stdin.write(JSON.stringify({ jpeg: jpeg.toString("base64"), box }) + "\n");
    const response = await result;
    signal.throwIfAborted();
    if (closing) throw Error("WINDOW_CLOSED");
    active = response.ok;
    return response;
  }
  try {
    await wait(true);
    signal.throwIfAborted();
    if (closing) throw Error("WINDOW_TRACKER_UNAVAILABLE");
    return { start: (image, box) => send(image, box, true), update: image => send(image, undefined, false), close };
  } catch (error) {
    await close();
    signal.throwIfAborted();
    throw error;
  }
}
