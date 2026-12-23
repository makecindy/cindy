import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { IPty } from 'node-pty';
import { terminalInputEvents, type TerminalDocument, type TerminalOutput } from '../../../../desktop/src/main/host-window-adapters/m10TerminalHandoff.js';
import { resolveTerminalTarget, startDeviceTerminal } from '../../../../desktop/src/main/device-terminal-window/deviceTerminalCommandsCore.js';
import { createHostSshPool } from '../../ssh/pool.js';
import { createTerminalDocumentHandoff, type TerminalHandoffPorts } from './terminalDocumentHandoff.js';

const controlledTerminal: TerminalHandoffPorts['executor'] = ports => {
  let window: Awaited<ReturnType<typeof ports.handoff>>;
  let child: IPty | undefined;
  let active: { generation: number; instance: string } | undefined;
  const dispose = () => {
    child?.kill();
    child = undefined;
    active = undefined;
  };
  return {
    async open(sender, raw) {
      const origin = ports.captureOpener(sender);
      const target = await resolveTerminalTarget(raw, ports.selfDeviceId(), async id =>
        (await ports.captureDevice(id)).alias, origin.assertCurrent);
      const check = await ports.ssh.capturePreferenceTarget(target.alias);
      window = await ports.handoff(origin, target.deviceId);
      check();
      return 1;
    },
    async start(_sender, generation, cols, rows) {
      const instance = randomUUID();
      await startDeviceTerminal(cols, rows, window.assertCurrent,
        async () => (await ports.captureDevice(window.deviceId)).alias, alias => alias, dispose,
        (alias, width, height) => {
          active = { generation, instance };
          child = ports.spawn('controlled', [alias], { cols: width, rows: height });
          child.onData(chunk => {
            if (active?.instance !== instance || window.signal.aborted) return;
            window.deliver({ generation, instance, chunk });
          });
          child.onExit(({ exitCode }) => {
            if (active?.instance !== instance || window.signal.aborted) return;
            window.deliver({ generation, instance, exit: { code: exitCode, signal: null } });
          });
        });
      return instance;
    },
    reattach(previousDocument, nextWindow, generation, cols, rows) {
      if (!active || !child || active.generation !== generation || window.document !== previousDocument) {
        throw new Error('STALE');
      }
      window = nextWindow;
      child.resize(Number(cols), Number(rows));
      return active.instance;
    },
    write(_sender, _epoch, _instance, data) { child?.write(String(data)); },
    resize(_sender, _epoch, _instance, cols, rows) { child?.resize(Number(cols), Number(rows)); },
    dispose,
  };
};

async function fixture(t: TestContext, options: { recoveryGraceMs?: number } = {}) {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'terminal-leaf-')));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  const user = path.join(profile, 'config');
  await fs.writeFile(user, 'Host studio\n  HostName fixture.invalid\n  User fixture\n');
  const db = { userId: 'owner' };
  const state = {
    held: 1, valid: true, ownerGeneration: 2, refresh: async () => {}, duringSpawn: () => {},
    candidate: true, registration: new AbortController(),
  };
  const ssh = createHostSshPool({
    profileDir: profile, configFiles: { user, managed: path.join(profile, 'managed') },
    db: () => db, owner: () => ({ dataOwnerId: 'owner', ownerGeneration: state.ownerGeneration, canEnterApp: true }),
    profileHold: () => null, holdGeneration: () => state.held, isOwnerBoundaryPending: () => false,
    requestWindow: async () => assert.fail('unexpected connection'),
    logger: { debug() {}, error() {}, info() {}, warn() {} },
  });
  const opener = {}, destination = {}, rival = {}, nextDestination = {};
  const source = new AbortController(), target = new AbortController();
  const nextTarget = new AbortController(), leaseLife = new AbortController();
  const lease = { profile, signal: leaseLife.signal, assertCurrent() { if (!state.valid) throw Error('expired'); } };
  const effects = { spawns: 0, kills: 0, writes: [] as string[], sizes: [] as number[][] };
  const output: TerminalOutput[] = [];
  const attempts: boolean[] = [];
  const terminal = {
    document: destination, owner: 'owner', ownerGeneration: 2, signal: target.signal,
    assertCurrent() { target.signal.throwIfAborted(); },
    deliver(event: TerminalOutput) { output.push(event); },
  };
  const nextTerminal = {
    document: nextDestination, owner: 'owner', ownerGeneration: 2, signal: nextTarget.signal,
    assertCurrent() { nextTarget.signal.throwIfAborted(); },
    deliver(event: TerminalOutput) { output.push(event); },
  };
  const selection = { current: terminal };
  let boundGeneration: number | undefined;
  let sequence = 0;
  const pending = new Map<string, { document: object; generation: number }>();
  const windows = {
    claim(document: object, ticket: { id: string; deviceId: string; generation: number }) {
      const expected = pending.get(ticket.id);
      if (!expected || document !== expected.document || ticket.generation !== expected.generation) return false;
      pending.delete(ticket.id);
      return true;
    },
    async handoff(openerDoc: TerminalDocument, deviceId: string, lifetime: AbortSignal) {
      const selected = selection.current;
      lifetime.throwIfAborted();
      openerDoc.signal.throwIfAborted();
      openerDoc.assertCurrent();
      selected.signal.throwIfAborted();
      selected.assertCurrent();
      if (boundGeneration === undefined) boundGeneration = ++sequence;
      const ticket = { id: randomUUID(), deviceId, generation: boundGeneration };
      pending.set(ticket.id, { document: selected.document, generation: ticket.generation });
      attempts.push(windows.claim(rival, ticket));
      if (state.candidate) {
        attempts.push(windows.claim(selected.document, ticket), windows.claim(selected.document, ticket));
      }
      if (pending.has(ticket.id)) {
        pending.delete(ticket.id);
        throw new Error('Terminal document changed');
      }
      const signal = AbortSignal.any([openerDoc.signal, selected.signal, lifetime]);
      return {
        owner: selected.owner,
        ownerGeneration: selected.ownerGeneration,
        document: selected.document,
        deviceId,
        generation: ticket.generation,
        signal,
        assertCurrent() {
          signal.throwIfAborted();
          openerDoc.assertCurrent();
          selected.assertCurrent();
        },
        deliver(event: TerminalOutput) { selected.deliver(event); },
      };
    },
  };
  const data: ((chunk: string) => void)[] = [];
  const exits: (() => void)[] = [];
  const host = createTerminalDocumentHandoff({
    executor: controlledTerminal, windows,
    current: sender => sender !== opener ? null : {
      owner: 'owner', document: opener, ownerGeneration: state.ownerGeneration, profile, lease,
      holdGeneration: state.held, self: 'self', signal: source.signal, ssh,
      assertCurrent() { source.signal.throwIfAborted(); },
    },
    registration: deviceId => ({
      deviceId, hostId: 'studio', alias: 'studio', state: 'ready', signal: state.registration.signal,
      assertCurrent() { state.registration.signal.throwIfAborted(); },
    }),
    refresh: () => state.refresh(),
    recoveryGraceMs: options.recoveryGraceMs,
    spawn(_command, args) {
      assert.deepEqual(args, ['studio']);
      effects.spawns++;
      state.duringSpawn();
      return {
        pid: 10,
        write(input: string) { effects.writes.push(input); },
        resize(x: number, y: number) { effects.sizes.push([x, y]); },
        kill() { effects.kills++; },
        onData(fn: (chunk: string) => void) { data.push(fn); return { dispose() {} }; },
        onExit(fn: (event: { exitCode: number }) => void) {
          exits.push(() => fn({ exitCode: 0 }));
          return { dispose() {} };
        },
      } as IPty;
    },
  });
  t.after(async () => { host.dispose(); await ssh.close(); });
  const open = () => {
    boundGeneration = undefined;
    return host.open(opener, { name: 'Studio', deviceId: 'work' });
  };
  const refresh = () => { selection.current = nextTerminal; };
  const start = (generation: number, document: object = destination, cols = 80, rows = 24) =>
    host.start(document, generation, cols, rows);
  const input = (generation: number, instance: string, terminalDoc = selection.current) =>
    terminalInputEvents(terminalDoc, generation, instance, host);
  return { open, refresh, start, input, host, terminal, nextTerminal, destination, nextDestination, rival,
    source, target, leaseLife, state, effects, output, data, exits, attempts, user };
}

test('terminal ticket grants exactly one document the ability to start', async t => {
  const f = await fixture(t);
  f.state.candidate = false;
  await assert.rejects(f.open());
  f.state.candidate = true;
  const generation = await f.open();
  assert.deepEqual(f.attempts, [false, false, true, false]);
  await assert.rejects(f.host.start(f.rival, generation, 80, 24));
  assert.equal(f.effects.spawns, 0);
  const id = await f.start(generation);
  f.data[0]('result');
  f.exits[0]();
  assert.deepEqual(f.output, [
    { generation, instance: id, chunk: 'result' },
    { generation, instance: id, exit: { code: 0, signal: null } },
  ]);
  assert.equal(f.effects.spawns, 1);
});

test('terminal rejects a replacement registration even if the alias is reused while queued', async t => {
  const f = await fixture(t);
  const generation = await f.open();
  f.state.refresh = async () => { f.state.registration = new AbortController(); };
  await assert.rejects(f.start(generation));
  assert.equal(f.effects.spawns, 0);
});

test('terminal loses admission before spawn on hold, owner change or lease release', async t => {
  for (const reason of ['lease', 'account', 'hold']) {
    const f = await fixture(t);
    const generation = await f.open();
    f.state.refresh = async () => {
      if (reason === 'lease') f.state.valid = false;
      if (reason === 'account') f.state.ownerGeneration++;
      if (reason === 'hold') f.state.held++;
    };
    await assert.rejects(f.start(generation));
    assert.equal(f.effects.spawns, 0);
  }
});

test('terminal delivers a completed start after hold advances but accepts no further input', async t => {
  const f = await fixture(t);
  const generation = await f.open();
  f.state.duringSpawn = () => queueMicrotask(() => f.state.held++);
  const instance = await f.start(generation);
  assert.equal(f.effects.spawns, 1);
  assert.ok(instance);
  f.host.write(f.destination, generation, instance, 'late');
  await Promise.resolve();
  assert.deepEqual(f.effects.writes, []);
});

test('terminal events stay on one PTY across restarts, replacement windows and navigation', async t => {
  const f = await fixture(t);
  const generation = await f.open();
  const old = await f.start(generation);
  const oldEvents = f.input(generation, old);
  const run = await f.start(generation);
  const events = f.input(generation, run);
  oldEvents.write(f.destination, generation, 'old');
  oldEvents.resize(f.destination, generation, 77, 33);
  f.host.write(f.rival, generation, run, 'rival');
  f.host.resize(f.rival, generation, run, 10, 10);
  events.write(f.destination, generation, '文');
  events.write(f.destination, generation, '\r');
  events.resize(f.destination, generation, 90, 24);
  await Promise.resolve();
  const next = await f.open();
  assert.notEqual(next, generation);
  const current = await f.start(next);
  f.host.write(f.destination, generation, current, 'old-generation');
  f.host.resize(f.destination, generation, current, 40, 10);
  f.target.abort();
  f.host.write(f.destination, next, current, 'late');
  f.host.resize(f.destination, next, current, 70, 20);
  await Promise.resolve();
  assert.equal(f.effects.writes.join(''), '文\r');
  assert.deepEqual(f.effects.sizes, [[90, 24]]);
  assert.equal(f.effects.kills, 2);
  f.host.dispose();
  assert.equal(f.effects.kills, 3);
});

test('terminal refresh within grace reattaches the same PTY and rejects old documents', async t => {
  const f = await fixture(t);
  const generation = await f.open();
  const id = await f.start(generation);
  f.data[0]('before');
  assert.deepEqual(f.output, [{ generation, instance: id, chunk: 'before' }]);
  f.output.length = 0;
  const oldEvents = f.input(generation, id, f.terminal);
  f.target.abort();
  assert.equal(f.effects.kills, 0);
  assert.equal(f.effects.spawns, 1);
  oldEvents.write(f.destination, generation, 'stale');
  await assert.rejects(f.start(generation + 100, f.nextDestination));
  f.refresh();
  const again = await f.start(generation, f.nextDestination, 100, 30);
  assert.equal(again, id);
  assert.equal(f.effects.spawns, 1);
  assert.equal(f.effects.kills, 0);
  assert.deepEqual(f.effects.sizes, [[100, 30]]);
  f.host.write(f.destination, generation, id, 'old-document');
  oldEvents.write(f.destination, generation, 'old-document');
  f.host.write(f.nextDestination, generation, id, 'fresh');
  await Promise.resolve();
  assert.deepEqual(f.effects.writes, ['fresh']);
  f.data[0]('after');
  assert.deepEqual(f.output, [{ generation, instance: id, chunk: 'after' }]);
});

test('terminal ends a detached session once the refresh grace expires', async t => {
  const f = await fixture(t, { recoveryGraceMs: 20 });
  const generation = await f.open();
  await f.start(generation);
  f.target.abort();
  assert.equal(f.effects.kills, 0);
  // real-wait: grace timer is real; wait past expiry to observe retire
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(f.effects.kills, 1);
  f.refresh();
  await assert.rejects(f.start(generation, f.nextDestination));
  assert.equal(f.effects.spawns, 1);
});

test('terminal ends a detached session on account change', async t => {
  const f = await fixture(t);
  const generation = await f.open();
  await f.start(generation);
  f.target.abort();
  f.state.ownerGeneration = 3;
  f.refresh();
  await assert.rejects(f.start(generation, f.nextDestination));
  assert.equal(f.effects.kills, 1);
  assert.equal(f.effects.spawns, 1);
});

test('terminal exits on opener, device and profile retirement', async t => {
  for (const reason of ['source', 'registration', 'lease']) {
    const f = await fixture(t);
    const gen = await f.open();
    await f.start(gen);
    if (reason === 'source') f.source.abort();
    if (reason === 'registration') f.state.registration.abort();
    if (reason === 'lease') f.leaseLife.abort();
    assert.equal(f.effects.kills, 1);
    await assert.rejects(f.start(gen));
    assert.equal(f.effects.spawns, 1);
  }
});
