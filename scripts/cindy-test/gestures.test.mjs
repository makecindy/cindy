import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { writeFile } from "node:fs/promises";
import { createAndroidDriver } from "./android.mjs";
import { openVM } from "./isolated.mjs";
import { sharp } from "./engine.mjs";

test("Android 滑动限定设备、前台应用和画面坐标，取消后不再发送", async () => {
  const calls = [];
  const controller = new AbortController();
  let game = "com.test.game";
  const driver = createAndroidDriver(async (args) => {
    if (args[0] === "devices") return "serial device model:Android";
    if (args[3] === "dumpsys")
      return (
        "mCurrentFocus=Window{123 u0 " +
        game +
        "/.Main}\ncur=40x60\nmShowingLockscreen=false"
      );
    if (args[3] === "pm") return "package:" + game;
    calls.push(args);
  });
  const [{ id }] = await driver.listDevices();
  const device = await driver.openDevice(id, controller.signal);
  await device.drag(1, 2, 39, 59);
  controller.abort();
  await assert.rejects(device.drag(1, 2, 39, 59), { name: "AbortError" });
  await assert.rejects(
    (await driver.openDevice(id)).drag(1, 2, 40, 59),
    /坐标/,
  );
  const current = await driver.openDevice(id);
  game = "com.test.other";
  await assert.rejects(current.drag(1, 2, 39, 59), /变化/);
  assert.deepEqual(calls, [
    ["-s", "serial", "shell", "input", "swipe", "1", "2", "39", "59", "240"],
  ]);
});

async function machine(t, interrupt = false) {
  const controller = new AbortController(),
    id = crypto.randomUUID(),
    inputs = [];
  const image = await sharp({
    create: { width: 20, height: 20, channels: 3, background: "#090909" },
  })
    .png()
    .toBuffer();
  const server = createServer((socket) => {
    socket.write('{"QMP":{}}\n');
    createInterface({ input: socket }).on("line", async (line) => {
      const req = JSON.parse(line);
      const values = {
        "query-uuid": { UUID: id },
        "query-display-options": { type: "none" },
        "query-status": { running: true },
        "query-mice": [{ current: true, absolute: true }],
      };
      if (req.execute === "screendump")
        await writeFile(req.arguments.filename, image);
      if (req.execute === "input-send-event") {
        inputs.push(...req.arguments.events);
        if (interrupt && inputs.at(-1).data.down) controller.abort();
      }
      if (req.execute === "send-key") inputs.push(req.arguments);
      socket.write(
        JSON.stringify({ id: req.id, return: values[req.execute] ?? {} }) +
          "\n",
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const vm = await openVM(id, controller.signal, server.address().port);
  t.after(() => vm.close());
  return { vm, inputs };
}

test("隔离虚拟机仅放行五种短按，每个动作都需要新画面", async (t) => {
  const { vm, inputs } = await machine(t);
  for (const [key, data] of Object.entries({
    Space: "spc",
    ArrowUp: "up",
    ArrowDown: "down",
    ArrowLeft: "left",
    ArrowRight: "right",
  })) {
    await assert.rejects(vm.key(key), /VM_KEY/);
    await vm.capture();
    await assert.rejects(vm.key("Control"), /VM_KEY/);
    await vm.key(key);
    assert.deepEqual(inputs.at(-1), {
      keys: [{ type: "qcode", data }],
      "hold-time": 60,
    });
  }
  assert.equal(inputs.length, 5);
});

test("隔离虚拟机从画面起点拖动到终点并松开", async (t) => {
  const { vm, inputs } = await machine(t);
  await vm.capture();
  await assert.rejects(vm.drag(0, 0, 20, 19), /VM_POINT/);
  await vm.drag(0, 0, 19, 19);
  assert.deepEqual(
    inputs.filter((e) => e.type === "btn").map((e) => e.data.down),
    [true, false],
  );
  assert.deepEqual(
    inputs.slice(-3, -1).map((e) => e.data.value),
    [32767, 32767],
  );
});

test("取消未完成的拖动时先释放按键再断开", async (t) => {
  const { vm, inputs } = await machine(t, true);
  await vm.capture();
  await assert.rejects(vm.drag(1, 2, 10, 11), { name: "AbortError" });
  assert.deepEqual(
    inputs.filter((e) => e.type === "btn").map((e) => e.data.down),
    [true, false],
  );
  assert.equal(inputs.length, 4);
});
