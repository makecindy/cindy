import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openTargetTracker } from "./target-tracker.mjs";

const image = Buffer.from([255, 216, 255, 217]);
const box = { left: 23, top: 349, right: 350, bottom: 421 };
const observed = { ok: true, box, scale: 1, confidence: 1, points: 23 };

function fixture() {
  const parent = new AbortController();
  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: () => assert.fail("tracker child ignores EOF"),
  });
  const commands = [];
  worker.stdin.on("data", chunk => commands.push(JSON.parse(chunk.toString())));
  worker.stdin.once("end", () => {
    worker.stdout.end();
    worker.emit("close", 0);
  });
  const open = () => openTargetTracker(parent.signal, () => {
    queueMicrotask(() => worker.stdout.write("READY\n"));
    return worker;
  });
  const reply = response => worker.stdout.write(JSON.stringify(response) + "\n");
  return { open, commands, parent, worker, reply };
}

test("one persistent tracker binds frames to a target until a loss or reset", async () => {
  const { open, commands, reply } = fixture();
  const tracker = await open();
  try {
    const initial = tracker.start(image, box);
    await assert.rejects(tracker.update(image), /WINDOW_BUSY/);
    reply(observed);
    assert.deepEqual(await initial, observed);
    const update = tracker.update(image);
    const growth = { ...observed, scale: 1.048, box: { ...box, left: 40.3 } };
    reply(growth);
    assert.deepEqual(await update, growth);
    const lost = tracker.update(image);
    reply({ ok: false, reason: "LOST_FLOW" });
    assert.deepEqual(await lost, { ok: false, reason: "LOST_FLOW" });
    assert.deepEqual(await tracker.update(image), { ok: false, reason: "NO_TARGET" });
    const next = tracker.start(image, box);
    reply(observed);
    assert.deepEqual(await next, observed);
    const jpeg = image.toString("base64");
    assert.deepEqual(commands, [{ jpeg, box }, { jpeg }, { jpeg }, { jpeg, box }]);
  } finally {
    await Promise.all([tracker.close(), tracker.close()]);
  }
  await assert.rejects(tracker.start(image, box), /WINDOW_CLOSED/);
});

test("no frame is sent until a valid target is available", async () => {
  const { open, commands } = fixture();
  const tracker = await open();
  try {
    for (const invalid of [null, undefined, {}, { ...box, left: 350 }, { ...box, bottom: 1001 },
      { ...box, top: -1 }, { ...box, left: 10.2 }, { ...box, extra: 1 }])
      assert.equal((await tracker.start(image, invalid)).reason, "INVALID_BOX");
    for (const input of [null, Buffer.alloc(0), "not-jpeg", Buffer.alloc(8 * 1024 * 1024 + 1)])
      assert.equal((await tracker.start(input, box)).reason, "INVALID_FRAME");
    assert.equal((await tracker.update(image)).reason, "NO_TARGET");
    assert.deepEqual(commands, []);
  } finally {
    await tracker.close();
  }
});

test("untrusted observations cannot resume motion", async () => {
  for (const bad of [null, { ok: false, reason: "raw exception" }, { ...observed, points: 1 },
    { ...observed, box: { ...box, right: 1100 } }, { ...observed, scale: 0 },
    { ...observed, confidence: 0.1 }]) {
    const { open, reply } = fixture();
    const tracker = await open();
    const pending = tracker.start(image, box);
    reply(bad);
    await assert.rejects(pending, /WINDOW_PROTOCOL_ERROR/);
    await tracker.close();
  }
});

test("cancel closes an in-flight worker", async () => {
  const { open, parent, worker } = fixture();
  const tracker = await open();
  const pending = tracker.start(image, box);
  parent.abort();
  await assert.rejects(pending, /WINDOW_CLOSED/);
  await tracker.close();
  assert.equal(worker.stdin.writableEnded, true);
  await assert.rejects(open(), { name: "AbortError" });
});
