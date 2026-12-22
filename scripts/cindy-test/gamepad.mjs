import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";

import { navigationPython } from "./python-runtime.mjs";

function startWorker(id) {
  const python = navigationPython('pad');
  if (process.platform !== "win32" || !python) throw Error("WINDOW_GAMEPAD_UNAVAILABLE");
  const script = fileURLToPath(new URL("./gamepad.py", import.meta.url));
  const env = { ...process.env };
  if (env.CINDY_TEST_GAMEPAD_PATH) {
    if (!isAbsolute(env.CINDY_TEST_GAMEPAD_PATH)) throw Error("WINDOW_GAMEPAD_UNAVAILABLE");
    env.PYTHONPATH = env.CINDY_TEST_GAMEPAD_PATH;
  }
  return spawn(python.executable, [...python.flags, "-u", script, id], {
    env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  });
}

export async function openGamepad(id, signal, start = startWorker) {
  if (typeof id !== "string" || !/^[1-9]\d{0,18}-[1-9]\d{0,9}-[1-9]\d{0,9}$/.test(id) ||
      !id.split("-").every((value, i) => Number.isSafeInteger(+value) && (!i || +value <= 0xffffffff)))
    throw Error("WINDOW_INVALID_ID");
  signal.throwIfAborted();
  const worker = start(id);
  const lines = createInterface({ input: worker.stdout });
  const lifetime = new AbortController();
  let pending, closing, timer, exited = false;
  const exit = new Promise(resolve => worker.once("close", () => {
    exited = true;
    clearTimeout(timer);
    resolve();
    stop("WINDOW_GAMEPAD_UNAVAILABLE");
  }));
  const abort = () => stop("WINDOW_CLOSED");
  function stop(reason) {
    if (closing) return closing;
    closing = exit;
    signal.removeEventListener("abort", abort);
    const error = Error(reason);
    lifetime.abort(error);
    pending?.reject(error);
    if (!exited) {
      worker.stdin.end();
      timer = setTimeout(() => worker.kill(), 1500);
    }
    return closing;
  }
  const close = () => stop("WINDOW_CLOSED");
  function wait(action, ms) {
    lifetime.signal.throwIfAborted();
    if (pending) throw Error("WINDOW_BUSY");
    const timeout = setTimeout(() => stop("WINDOW_GAMEPAD_TIMEOUT"), ms);
    return new Promise((resolve, reject) => {
      pending = { action, resolve, reject };
    }).finally(() => {
      clearTimeout(timeout);
      pending = undefined;
    });
  }
  worker.once("error", () => stop("WINDOW_GAMEPAD_UNAVAILABLE"));
  worker.stdin.on("error", () => stop("WINDOW_GAMEPAD_UNAVAILABLE"));
  worker.stdout.on("error", () => stop("WINDOW_GAMEPAD_UNAVAILABLE"));
  lines.on("line", line => {
    if (closing) return;
    if (/^ERR WINDOW_(?:FOCUS_CHANGED|LOST|INVALID_ID|GAMEPAD_(?:CONFLICT|INVALID_MOVE|UNAVAILABLE|UNVERIFIED|TIMEOUT))$/.test(line))
      return stop(line.slice(4));
    if (pending?.action === "init" && line === "READY") return pending.resolve();
    if (pending?.action === "steer" && line === "STEERED") return pending.resolve();
    if (pending?.action === "move" && /^MOVED [1-9]\d{1,3}$/.test(line))
      return pending.resolve({ heldMs: Number(line.slice(6)) });
    stop("WINDOW_PROTOCOL_ERROR");
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    await wait("init", 10000);
    lifetime.signal.throwIfAborted();
    return {
      signal: lifetime.signal,
      async move(x, y, ms) {
        signal.throwIfAborted();
        if (![x, y, ms].every(Number.isInteger) || (!x && !y) || Math.abs(x) > 100 ||
            Math.abs(y) > 100 || ms < 100 || ms > 1800) throw Error("WINDOW_GAMEPAD_INVALID_MOVE");
        const result = wait("move", ms + 1800);
        worker.stdin.write(`move ${x} ${y} ${ms}\n`);
        const receipt = await result;
        lifetime.signal.throwIfAborted();
        return receipt;
      },
      async steer(x, y) {
        signal.throwIfAborted();
        if (![x, y].every(v => Number.isInteger(v) && Math.abs(v) <= 100))
          throw Error("WINDOW_GAMEPAD_INVALID_MOVE");
        const result = wait("steer", 300);
        worker.stdin.write(`steer ${x} ${y}\n`);
        await result;
        lifetime.signal.throwIfAborted();
      },
      close,
    };
  } catch (error) {
    await close();
    signal.throwIfAborted();
    throw error;
  }
}
