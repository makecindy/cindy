import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { writeFile, readFile } from "node:fs/promises";
import { sharp, validate, run } from "./engine.mjs";
import { listVMs, openVM } from "./isolated.mjs";

test("virtual display keeps pointer actions inside the selected guest", async (t) => {
  const id = crypto.randomUUID();
  let display = "none";
  const events = [];
  const image = await sharp({
    create: { width: 32, height: 32, channels: 3, background: "#123456" },
  })
    .png()
    .toBuffer();
  const server = createServer((socket) => {
    socket.write('{"QMP":{}}\n');
    const lines = createInterface({ input: socket });
    lines.on("line", async (line) => {
      const req = JSON.parse(line);
      const values = {
        "query-uuid": { UUID: id },
        "query-display-options": { type: display },
        "query-status": { running: true },
        "query-mice": [{ current: true, absolute: true }],
      };
      if (req.execute === "screendump")
        await writeFile(req.arguments.filename, image);
      if (req.execute === "input-send-event") events.push(req.arguments.events);
      socket.write(
        JSON.stringify({ id: req.id, return: values[req.execute] ?? {} }) +
          "\n",
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port,
    signal = new AbortController().signal;
  assert.deepEqual(await listVMs(""), []);
  assert.equal((await listVMs(port))[0].id, id);
  assert.throws(() => validate({ target: "vm", count: 2, color: "#dddddd" }));
  await assert.rejects(openVM("other", signal, port), /VM_CHANGED/);
  const vm = await openVM(id, signal, port);
  t.after(() => vm.close());
  await assert.rejects(vm.click(0, 0), /VM_POINT/);
  assert.deepEqual(await vm.capture(), image);
  await vm.click(31, 0);
  assert.deepEqual(
    events[0].map((e) => e.data.value ?? e.data.down),
    [32767, 0, true, false],
  );
  await vm.capture();
  display = "gtk";
  await assert.rejects(vm.click(1, 1), /VM_NOT_ISOLATED/);
  assert.equal(events.length, 1);
});

test("focus guard stops before another operation", async () => {
  const result = await run(
    {
      capture: async () => {
        throw Error("WINDOW_FOCUS_CHANGED");
      },
    },
    {},
    new AbortController().signal,
    () => {},
  );
  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 0);
  assert.match(result.reason, /前台变化/);
});

test("desktop adapters and startup never request system input or activation", async () => {
  for (const file of [
    "mac.swift",
    "windows.ps1",
    "windows.mjs",
    "mac.mjs",
    "server.mjs",
  ]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(
      source,
      /SetForegroundWindow|SetCursorPos|SendInput|PostMessage|mouse_event|keybd_event|CGEvent|\.activate\(|rundll32|FileProtocolHandler/i,
    );
  }
});
