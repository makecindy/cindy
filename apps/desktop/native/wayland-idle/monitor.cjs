// Read-only Wayland client for wl_registry, wl_display.sync and ext-idle-notify-v1.
// A dedicated worker can drain compositor events while the synchronous Electron
// guard waits for a fresh sync reply. It never binds keyboard/pointer objects.
// Requests and their numeric opcodes follow wayland.xml and staging/ext-idle-notify/
// ext-idle-notify-v1.xml in wayland-protocols. All bound events are fd-free.
const net = require('node:net');
const { endianness } = require('node:os');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

function createMonitor(socketPath) {
  let worker;
  function close() {
    worker?.terminate();
    worker = undefined;
  }
  function start() {
    if (worker) return;
    worker = new Worker(__filename, { workerData: { waylandIdleSocket: socketPath } });
    const current = worker;
    const reset = () => { if (worker === current) worker = undefined; };
    worker.once('error', reset);
    worker.once('exit', reset);
    worker.unref();
  }
  return {
    start,
    close,
    sample() {
      start();
      // Each request has its own reply slot. A late reply cannot authorize a retry.
      const result = new Int32Array(new SharedArrayBuffer(8));
      worker.postMessage(result);
      if (Atomics.wait(result, 0, 0, 250) === 'timed-out') {
        close();
        return NaN;
      }
      return result[1] < 0 ? NaN : result[1];
    },
  };
}
module.exports = { createMonitor };

function serve(socketPath) {
  const socket = net.createConnection(socketPath);
  const pending = [];
  let bytes = Buffer.alloc(0);
  let seat, notifier, version, capabilities, idleSince;
  let initialized = false;
  // IDs 1 and 2 are the display and registry. Allocate subsequent IDs in order.
  // Never reuse a callback ID before the server has retired it.
  let nextId = 3;
  let seatId, notificationId;
  const retired = [];
  const awaitingDelete = new Set();
  const allocate = () => retired.pop() ?? nextId++;
  const callbacks = new Map();
  const registry = 2;
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  function string(s) {
    const len = Buffer.byteLength(s) + 1;
    const padded = Buffer.alloc(Math.ceil(len / 4) * 4);
    padded.write(s);
    return Buffer.concat([u32(len), padded]);
  }
  function request(object, opcode, ...args) {
    const length = 8 + args.reduce((n, b) => n + b.length, 0);
    socket.write(Buffer.concat([u32(object), u32(length * 65536 + opcode), ...args]));
  }
  function sync(done) {
    const id = allocate();
    if (id >= 0xff000000) return fail();
    callbacks.set(id, done);
    request(1, 0, u32(id));
  }
  function reply(result, seconds) {
    result[1] = seconds;
    Atomics.store(result, 0, 1);
    Atomics.notify(result, 0);
  }
  function fail() {
    for (const result of pending.splice(0)) reply(result, -1);
    socket.destroy();
    parentPort.close();
  }
  function sample(result) {
    sync(() => {
      const index = pending.indexOf(result);
      if (index < 0) return;
      pending.splice(index, 1);
      // Zero-timeout notifications mark transitions, not a stopwatch. Count
      // only time observed after idled. This is a lower bound even for a
      // delayed event, a new connection, or an imprecise compositor timer.
      if (!capabilities || idleSince === undefined) return reply(result, -1);
      const seconds = idleSince === null ? 0 : Math.floor((performance.now() - idleSince) / 1000);
      reply(result, Math.min(seconds, 0x7fffffff));
    });
  }
  parentPort.on('message', result => {
    pending.push(result);
    if (socket.destroyed) return fail();
    if (initialized) sample(result);
  });
  function bind(name, iface, v, id) {
    request(registry, 0, u32(name), string(iface), u32(v), u32(id));
  }
  socket.on('connect', () => {
    request(1, 1, u32(registry));
    sync(() => {
      if (!seat || !notifier) return fail();
      seatId = allocate();
      const notifierId = allocate();
      notificationId = allocate();
      bind(seat, 'wl_seat', 1, seatId);
      bind(notifier, 'ext_idle_notifier_v1', version, notifierId);
      request(notifierId, version >= 2 ? 2 : 1, u32(notificationId), u32(0), u32(seatId));
      initialized = true;
      for (const result of pending) sample(result);
    });
  });
  function event(object, opcode, payload) {
    if (object === 1 && opcode === 1 && payload.length === 4) {
      const id = payload.readUInt32LE();
      if (!awaitingDelete.delete(id)) return fail();
      retired.push(id); // wl_display.delete_id
      return;
    }
    if (object === registry && opcode === 0) {
      const name = payload.readUInt32LE(0);
      const len = payload.readUInt32LE(4);
      const padded = Math.ceil(len / 4) * 4;
      if (!name || !len || payload.length !== 12 + padded || payload[7 + len] !== 0) return fail();
      const iface = payload.toString('ascii', 8, 7 + len);
      const v = payload.readUInt32LE(8 + padded);
      if (iface === 'wl_seat') {
        if (seat || !v) return fail(); // ambiguous seat, do not use another seat's idle
        seat = name;
      }
      if (iface === 'ext_idle_notifier_v1') {
        if (notifier || !v) return fail();
        notifier = name;
        version = Math.min(v, 2);
      }
      return;
    }
    if (object === registry && opcode === 1 && payload.length === 4) {
      if ([seat, notifier].includes(payload.readUInt32LE())) fail();
      return;
    }
    if (object === seatId && opcode === 0 && payload.length === 4) {
      const next = payload.readUInt32LE() & 7; // pointer, keyboard, touch
      if (capabilities !== undefined && capabilities !== next) return fail();
      capabilities = next;
      return;
    }
    if (object === notificationId && payload.length === 0) {
      if (opcode === 0 && typeof idleSince !== 'number') { idleSince = performance.now(); return; }
      if (opcode === 1 && typeof idleSince === 'number') { idleSince = null; return; }
    }
    if (opcode === 0 && payload.length === 4 && callbacks.has(object)) {
      const done = callbacks.get(object);
      callbacks.delete(object);
      awaitingDelete.add(object);
      return done();
    }
    fail();
  }
  socket.on('data', chunk => {
    bytes = Buffer.concat([bytes, chunk]);
    try {
      while (!socket.destroyed && bytes.length >= 8) {
        const length = bytes.readUInt16LE(6);
        if (length < 8 || length % 4) return fail();
        if (length > bytes.length) break;
        event(bytes.readUInt32LE(), bytes.readUInt16LE(4), bytes.subarray(8, length));
        bytes = bytes.subarray(length);
      }
    } catch { fail(); }
  });
  socket.on('error', fail);
  socket.on('close', fail);
}
if (!isMainThread && workerData?.waylandIdleSocket && endianness() === 'LE') serve(workerData.waylandIdleSocket);
