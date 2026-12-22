import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

async function start() {
  if (process.platform !== "darwin") throw new Error("MAC_ONLY");
  const run = promisify(execFile);
  try {
    await run("/usr/bin/xcode-select", ["-p"], { timeout: 3000 });
  } catch {
    throw new Error("MAC_SWIFT_REQUIRED");
  }
  const worker = spawn(
    "/usr/bin/swift",
    [fileURLToPath(new URL("./mac.swift", import.meta.url))],
    {
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const lines = createInterface({ input: worker.stdout });
  let pending;
  let closed = false;
  function close(reason = "WINDOW_CLOSED") {
    if (closed) return;
    closed = true;
    pending?.reject(new Error(reason));
    worker.kill();
  }
  worker.once("error", () => close("MAC_SWIFT_REQUIRED"));
  worker.stdin.on("error", () => close("WINDOW_PIPE_FAILED"));
  lines.once("close", () => close("WINDOW_BRIDGE_EXITED"));
  lines.on("line", (line) => {
    if (!pending) return close("WINDOW_PROTOCOL_ERROR");
    if (/^ERR [A-Z_]+$/.test(line)) return close(line.slice(4));
    pending.resolve(line);
  });
  async function send(command) {
    if (closed) throw new Error("WINDOW_CLOSED");
    if (pending) throw new Error("WINDOW_BUSY");
    const timer = setTimeout(() => close("WINDOW_TIMEOUT"), 30_000);
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        worker.stdin.write(command + "\n");
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }
  return { send, close };
}

export async function listWindows() {
  const bridge = await start();
  try {
    return JSON.parse(await bridge.send("list"));
  } finally {
    bridge.close();
  }
}

export async function openWindow(id, connect = start) {
  if (
    typeof id !== "string" ||
    !/^\d{1,10}-\d{1,10}-\d{1,19}-\d{1,5}-\d{1,5}$/.test(id)
  ) {
    throw new Error("WINDOW_INVALID_ID");
  }
  const bridge = await connect();
  const [width, height] = id.split("-").slice(-2).map(Number);
  async function request(command, decode) {
    try {
      return decode(await bridge.send(command));
    } catch (error) {
      bridge.close();
      throw error;
    }
  }
  function ok(value) {
    if (value !== "OK") throw new Error("WINDOW_PROTOCOL_ERROR");
  }
  await request("bind " + id, ok);
  return {
    async capture() {
      return request("capture", (value) => {
        const png = Buffer.from(value, "base64");
        if (
          png.length < 24 ||
          png.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
          png.readUInt32BE(16) !== width ||
          png.readUInt32BE(20) !== height
        ) {
          throw new Error("WINDOW_INVALID_FRAME");
        }
        return png;
      });
    },
    async click(x, y) {
      if (
        ![x, y].every(Number.isInteger) ||
        x < 0 ||
        y < 0 ||
        x >= width ||
        y >= height
      ) {
        throw new Error("WINDOW_INVALID_POINT");
      }
      await request("click " + x + " " + y, ok);
    },
    async close() {
      bridge.close();
    },
  };
}
