// An isolated compositor peer validates the actual wire requests, round trips,
// event ordering and loss of the connection. This never accesses a user's seat.
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');
const { once } = require('node:events');
const { createServer } = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMonitor } = require('./monitor.cjs');

if (!isMainThread) {
  const { socketPath, noNotifier, multiSeat, noDevices } = workerData;
  let client, notification, stall = false;
  function uint(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
  function send(id, opcode, body = Buffer.alloc(0)) {
    client.write(Buffer.concat([uint(id), uint((8 + body.length) * 65536 + opcode), body]));
  }
  function global(name, iface, version) {
    const len = iface.length + 1;
    const padded = Buffer.alloc(Math.ceil(len / 4) * 4);
    padded.write(iface);
    send(2, 0, Buffer.concat([uint(name), uint(len), padded, uint(version)]));
  }
  createServer(socket => {
    client = socket;
    let bytes = Buffer.alloc(0), next = 2, seat, notifier;
    const free = new Set();
    const assert = require('node:assert/strict');
    const allocate = id => { if (!free.delete(id)) assert.equal(id, next++); };
    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, chunk]);
      while (bytes.length >= 8 && bytes.length >= bytes.readUInt16LE(6)) {
        const id = bytes.readUInt32LE(), opcode = bytes.readUInt16LE(4), len = bytes.readUInt16LE(6);
        const data = bytes.subarray(8, len);
        bytes = bytes.subarray(len);
        if (id === 1 && opcode === 1) {
          allocate(data.readUInt32LE());
          global(14, 'wl_seat', 9);
          if (multiSeat) global(15, 'wl_seat', 9);
          if (!noNotifier) global(22, 'ext_idle_notifier_v1', 2);
        } else if (id === 1 && opcode === 0) {
          const callback = data.readUInt32LE();
          allocate(callback);
          if (stall) continue;
          send(callback, 0, uint(0));
          send(1, 1, uint(callback));
          free.add(callback);
        } else if (id === 2 && opcode === 0) {
          const object = data.readUInt32LE(data.length - 4);
          allocate(object);
          if (data.readUInt32LE() === 14) {
            seat = object;
            send(seat, 0, uint(noDevices ? 0 : 3));
          }
          else if (data.readUInt32LE() === 22) notifier = object;
          else assert.fail('unexpected global');
        } else {
          assert.equal(id, notifier);
          assert.equal(opcode, 2);
          assert.equal(data.readUInt32LE(4), 0);
          assert.equal(data.readUInt32LE(8), seat);
          notification = data.readUInt32LE();
          allocate(notification);
        }
      }
    });
  }).listen(socketPath, () => parentPort.postMessage('ready'));
  parentPort.on('message', action => {
    if (action === 'idle') send(notification, 0);
    if (action === 'resume') send(notification, 1);
    if (action === 'disconnect') client.destroy();
    if (action === 'stall') stall = true;
    parentPort.postMessage('done');
  });
} else {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  async function fixture(t, options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-idle-'));
    const socketPath = path.join(dir, 'seat');
    const server = new Worker(__filename, { workerData: { socketPath, ...options } });
    const monitor = createMonitor(socketPath);
    t.after(async () => { monitor.close(); await server.terminate(); fs.rmSync(dir, { recursive: true, force: true }); });
    await once(server, 'message');
    return { sample: monitor.sample, async event(action) {
      const done = once(server, 'message');
      server.postMessage(action);
      await done;
    } };
  }
  test('an idle notification permits the three-second boundary and resumed input revokes it', async t => {
    const peer = await fixture(t);
    assert.ok(Number.isNaN(peer.sample()));
    await peer.event('idle');
    assert.equal(peer.sample(), 0);
    // real-wait: the separate production worker measures continuous idle with its own monotonic clock.
    await delay(3050);
    assert.ok(peer.sample() >= 3);
    await peer.event('resume');
    assert.equal(peer.sample(), 0);
  });
  for (const action of ['disconnect', 'stall']) {
    test('a previously idle peer cannot authorize input after ' + action, async t => {
      const peer = await fixture(t);
      assert.ok(Number.isNaN(peer.sample()));
      await peer.event('idle');
      assert.equal(peer.sample(), 0);
      // real-wait: the separate production worker measures continuous idle with its own monotonic clock.
      await delay(3050);
      assert.ok(peer.sample() >= 3);
      await peer.event(action);
      assert.ok(Number.isNaN(peer.sample()));
    });
  }
  for (const options of [{ noNotifier: true }, { multiSeat: true }, { noDevices: true }]) {
    test('unusable compositor reports unknown ' + JSON.stringify(options), async t => {
      const peer = await fixture(t, options);
      assert.ok(Number.isNaN(peer.sample()));
    });
  }
}
