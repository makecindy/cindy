import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, unlink, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sharp } from "./engine.mjs";
import { setTimeout as delay } from "node:timers/promises";

const keys = new Map([
  ["Space", "spc"],
  ["ArrowUp", "up"],
  ["ArrowDown", "down"],
  ["ArrowLeft", "left"],
  ["ArrowRight", "right"],
]);

async function connect(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("VM_CONFIG");
  const socket = createConnection({ host: "127.0.0.1", port });
  const lines = createInterface({ input: socket });
  const stream = lines[Symbol.asyncIterator]();
  const close = () => socket.destroy();
  socket.on("error", close);
  lines.on("error", close);
  let seq = 0;
  async function command(execute, args) {
    const id = ++seq;
    const timer = setTimeout(close, 4000);
    try {
      if (execute)
        socket.write(JSON.stringify({ execute, arguments: args, id }) + "\n");
      for (;;) {
        const { value, done } = await stream.next();
        if (done || value.length > 65536) throw Error("VM_DISCONNECTED");
        const reply = JSON.parse(value);
        if (reply.event) continue;
        if (!execute && reply.QMP) return;
        if (reply.id !== id || !("return" in reply)) throw Error("VM_PROTOCOL");
        return reply.return;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await command();
    await command("qmp_capabilities");
    const { UUID: id } = await command("query-uuid");
    if (!/^[0-9a-f-]{36}$/i.test(id) || !/[1-9a-f]/i.test(id))
      throw Error("VM_UUID");
    async function guard() {
      if (
        (await command("query-display-options")).type !== "none" ||
        !(await command("query-status")).running ||
        !(await command("query-mice")).some((m) => m.current && m.absolute)
      )
        throw Error("VM_NOT_ISOLATED");
    }
    await guard();
    return { id, command, guard, close };
  } catch (e) {
    close();
    throw e;
  }
}

export async function listVMs(port = process.env.CINDY_TEST_QMP_PORT) {
  if (!port) return [];
  const vm = await connect(Number(port));
  try {
    return [{ id: vm.id, title: "QEMU · " + vm.id.slice(0, 8) }];
  } finally {
    vm.close();
  }
}

export async function openVM(
  id,
  signal,
  port = process.env.CINDY_TEST_QMP_PORT,
) {
  const vm = await connect(Number(port));
  if (id !== vm.id) {
    vm.close();
    throw Error("VM_CHANGED");
  }
  let size,
    dragging,
    ready = false;
  const shutdown = new AbortController();
  signal = AbortSignal.any([signal, shutdown.signal]);
  const stop = () => {
    if (!dragging) vm.close();
  };
  if (signal.aborted) {
    vm.close();
    signal.throwIfAborted();
  }
  signal.addEventListener("abort", stop, { once: true });
  const valid = (x, y) =>
    [x, y].every(Number.isInteger) &&
    x >= 0 &&
    y >= 0 &&
    x < size.width &&
    y < size.height;
  const button = (down) => ({ type: "btn", data: { button: "left", down } });
  const position = (x, y) =>
    [x, y].map((v, i) => ({
      type: "abs",
      data: {
        axis: i ? "y" : "x",
        value: Math.round((v * 32767) / ((i ? size.height : size.width) - 1)),
      },
    }));
  const send = (...events) => vm.command("input-send-event", { events });
  async function prepare() {
    ready = false;
    signal.throwIfAborted();
    await vm.guard();
    signal.throwIfAborted();
  }
  async function performDrag(x, y, toX, toY) {
    await send(...position(x, y));
    signal.throwIfAborted();
    try {
      await send(button(true));
      for (let i = 1; i <= 10; i++) {
        await delay(20, undefined, { signal });
        signal.throwIfAborted();
        await send(
          ...position(x + ((toX - x) * i) / 10, y + ((toY - y) * i) / 10),
        );
      }
    } finally {
      await send(button(false));
    }
    signal.throwIfAborted();
  }
  return {
    async capture() {
      if (dragging) throw Error("VM_BUSY");
      ready = false;
      signal.throwIfAborted();
      await vm.guard();
      const dir = await mkdtemp(join(tmpdir(), "cindytest-"));
      const filename = join(dir, "frame.png");
      try {
        await vm.command("screendump", { filename, format: "png" });
        const data = await readFile(filename);
        const { width, height, format } = await sharp(data, {
          limitInputPixels: 16000000,
        }).metadata();
        if (
          format !== "png" ||
          width < 2 ||
          height < 2 ||
          (size && (size.width !== width || size.height !== height))
        )
          throw Error("VM_CHANGED");
        size = { width, height };
        ready = true;
        return data;
      } finally {
        await unlink(filename).catch(() => {});
        await rmdir(dir).catch(() => {});
      }
    },
    async click(x, y) {
      if (!ready || !valid(x, y)) throw Error("VM_POINT");
      await prepare();
      signal.throwIfAborted();
      await send(...position(x, y), button(true), button(false));
    },
    async drag(x, y, toX, toY) {
      if (
        !ready ||
        !valid(x, y) ||
        !valid(toX, toY) ||
        (x === toX && y === toY)
      )
        throw Error("VM_POINT");
      await prepare();
      signal.throwIfAborted();
      dragging = performDrag(x, y, toX, toY);
      try {
        await dragging;
      } finally {
        dragging = undefined;
        if (signal.aborted) vm.close();
      }
    },
    async key(key) {
      if (!ready || !keys.has(key)) throw Error("VM_KEY");
      await prepare();
      signal.throwIfAborted();
      await vm.command("send-key", {
        keys: [{ type: "qcode", data: keys.get(key) }],
        "hold-time": 60,
      });
    },
    async close() {
      shutdown.abort();
      await dragging?.catch(() => {});
      vm.close();
    },
  };
}
