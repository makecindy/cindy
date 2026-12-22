import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { openGamepad } from "./gamepad.mjs";

function fixture(reply = "READY") {
  const parent = new AbortController();
  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: () => assert.fail("worker should detach on EOF"),
  });
  const commands = [];
  worker.stdin.on("data", chunk => commands.push(chunk.toString()));
  worker.stdin.once("end", () => {
    worker.stdout.end();
    worker.emit("close", 0);
  });
  const open = () => openGamepad("45-6-7", parent.signal, id => {
    assert.equal(id, "45-6-7");
    queueMicrotask(() => worker.stdout.write(reply + "\n"));
    return worker;
  });
  return { open, commands, parent, worker };
}

test("malformed window bindings and pre-cancelled runs never create a controller", async () => {
  const start = () => assert.fail("worker started");
  const parent = new AbortController();
  for (const id of [undefined, "1-2", "0-2-3", "1-0-3", "1-2-0", "1-2-3\nmove 1 0 123",
    "1234567890123456789-2-3", "1-4294967296-3", "1-2-4294967296"])
    await assert.rejects(openGamepad(id, parent.signal, start), /WINDOW_INVALID_ID/);
  parent.abort();
  await assert.rejects(openGamepad("1-2-3", parent.signal, start), { name: "AbortError" });
});

test("one worker accepts bounded stick movements and closes without leaving a command queued", async () => {
  const { open, worker, commands } = fixture();
  const pad = await open();
  try {
    for (const args of [[0, 0, 100], [-101, 0, 200], [1, 101, 200], [0, -1, 99], [1, 1, 1801],
      ["5", 2, 500], [1.1, 2, 300], [1, 2, 200.25], [100, -Infinity, 1800], [1, NaN, 1800]])
      await assert.rejects(pad.move(...args), /WINDOW_GAMEPAD_INVALID_MOVE/);
    assert.deepEqual(commands, []);
    const first = pad.move(-100, 0, 100);
    await assert.rejects(pad.move(0, 50, 200), /WINDOW_BUSY/);
    assert.deepEqual(commands, ["move -100 0 100\n"]);
    worker.stdout.write("MOVED 104\n");
    assert.deepEqual(await first, { heldMs: 104 });
    const second = pad.move(0, 100, 1800);
    worker.stdout.write("MOVED 1807\n");
    assert.deepEqual(await second, { heldMs: 1807 });
    assert.deepEqual(commands, ["move -100 0 100\n", "move 0 100 1800\n"]);
  } finally {
    await Promise.all([pad.close(), pad.close()]);
  }
  assert.equal(worker.stdin.writableEnded, true);
  await assert.rejects(pad.move(0, 10, 250), /WINDOW_CLOSED/);
});

test("a second controller is refused before any move", async () => {
  const { open, commands, worker } = fixture("ERR WINDOW_GAMEPAD_CONFLICT");
  await assert.rejects(open(), /WINDOW_GAMEPAD_CONFLICT/);
  assert.equal(worker.stdin.writableEnded, true);
  assert.deepEqual(commands, []);
});

test("continuous directions share one controller and can explicitly release before a timed move", async () => {
  const { open, commands, worker } = fixture();
  const pad = await open();
  try {
    for (const args of [[-101, 0], [0, 101], [1.2, 0], [Infinity, 0], [0, "1"], [0, NaN]])
      await assert.rejects(pad.steer(...args), /WINDOW_GAMEPAD_INVALID_MOVE/);
    assert.deepEqual(commands, []);
    const first = pad.steer(-100, 100);
    await assert.rejects(pad.steer(0, 100), /WINDOW_BUSY/);
    await assert.rejects(pad.move(0, 100, 100), /WINDOW_BUSY/);
    worker.stdout.write("STEERED\n");
    await first;
    for (const args of [[15, 85], [0, 0]]) {
      const next = pad.steer(...args);
      worker.stdout.write("STEERED\n");
      await next;
    }
    const timed = pad.move(-90, 0, 110);
    worker.stdout.write("MOVED 111\n");
    assert.deepEqual(await timed, { heldMs: 111 });
    assert.deepEqual(commands, ["steer -100 100\n", "steer 15 85\n", "steer 0 0\n", "move -90 0 110\n"]);
  } finally {
    await pad.close();
  }
});

test("pad watchdog expiration closes the channel between steering commands", async () => {
  const { open, worker, commands } = fixture();
  const pad = await open();
  const first = pad.steer(-15, 100);
  worker.stdout.write("STEERED\n");
  await first;
  worker.stdout.write("ERR WINDOW_GAMEPAD_TIMEOUT\n");
  assert.equal(pad.signal.aborted, true);
  await assert.rejects(pad.steer(0, 100), /WINDOW_GAMEPAD_TIMEOUT/);
  await pad.close();
  assert.deepEqual(commands, ["steer -15 100\n"]);
});

test("a timed movement response cannot acknowledge a steering request", async () => {
  const { open, worker } = fixture();
  const pad = await open();
  const pending = pad.steer(0, 100);
  worker.stdout.write("MOVED 100\n");
  await assert.rejects(pending, /WINDOW_PROTOCOL_ERROR/);
  await pad.close();
});

test("an idle foreground change terminates the session and blocks all later moves", async () => {
  const { open, commands, worker } = fixture();
  const pad = await open();
  worker.stdout.write("ERR WINDOW_FOCUS_CHANGED\n");
  assert.equal(pad.signal.aborted, true);
  await assert.rejects(pad.move(1, 1, 500), /WINDOW_FOCUS_CHANGED/);
  await pad.close();
  assert.deepEqual(commands, []);
});

for (const [reason, expected] of [
  ["ERR WINDOW_LOST", /WINDOW_LOST/],
  ["ERR WINDOW_GAMEPAD_UNVERIFIED", /WINDOW_GAMEPAD_UNVERIFIED/],
  ["MOVED bad", /WINDOW_PROTOCOL_ERROR/],
  ["ERR unexpected text", /WINDOW_PROTOCOL_ERROR/],
  ["abort", /WINDOW_CLOSED/],
]) {
  test("in-flight stick interrupted by " + reason, async () => {
    const { open, commands, worker, parent } = fixture();
    const pad = await open();
    const move = pad.move(-40, 75, 1700);
    if (reason === "abort") parent.abort();
    else worker.stdout.write(reason + "\n");
    await assert.rejects(move, expected);
    await pad.close();
    assert.equal(worker.stdin.writableEnded, true);
    assert.deepEqual(commands, ["move -40 75 1700\n"]);
  });
}
