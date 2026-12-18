import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { IPty } from 'node-pty';
import { createM10TerminalHandoff, terminalInputEvents, type TerminalOutput } from '../../../../desktop/src/main/host-window-adapters/m10TerminalHandoff.js';
import { resolveTerminalTarget, startDeviceTerminal } from '../../../../desktop/src/main/device-terminal-window/deviceTerminalCommandsCore.js';
import { createHostSshPool } from '../../ssh/pool.js';
import { createTerminalDocumentHandoff, type TerminalHandoffPorts } from './terminalDocumentHandoff.js';

const controlledTerminal: TerminalHandoffPorts['executor'] = ports => {
  let window: Awaited<ReturnType<typeof ports.handoff>>;
  let child: IPty | undefined;
  const dispose = () => { child?.kill(); child = undefined; };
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
          child = ports.spawn('controlled', [alias], { cols: width, rows: height });
          child.onData(chunk => window.deliver({ generation, instance, chunk }));
          child.onExit(({ exitCode }) => window.deliver({ generation, instance, exit: { code: exitCode, signal: null } }));
        });
      return instance;
    },
    write(_sender, _epoch, _instance, data) { child?.write(String(data)); },
    resize(_sender, _epoch, _instance, cols, rows) { child?.resize(Number(cols), Number(rows)); },
    dispose,
  };
};

async function fixture(t: TestContext) {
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
  const opener = {}, destination = {}, rival = {};
  const source = new AbortController(), target = new AbortController(), leaseLife = new AbortController();
  const lease = { profile, signal: leaseLife.signal, assertCurrent() { if (!state.valid) throw Error('expired'); } };
  const effects = { spawns: 0, kills: 0, writes: [] as string[], sizes: [] as number[][] };
  const output: TerminalOutput[] = [];
  const attempts: boolean[] = [];
  const terminal = {
    document: destination, owner: 'owner', ownerGeneration: 2, signal: target.signal,
    assertCurrent() { target.signal.throwIfAborted(); },
    deliver(event: TerminalOutput) { output.push(event); },
  };
  const windows = createM10TerminalHandoff({
    select: async () => terminal,
    async present(document, ticket) {
      attempts.push(windows.claim(rival, ticket));
      if (state.candidate) attempts.push(windows.claim(document, ticket), windows.claim(document, ticket));
    },
  });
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
  const open = () => host.open(opener, { name: 'Studio', deviceId: 'work' });
  const start = (generation: number) => host.start(destination, generation, 80, 24);
  const input = (generation: number, instance: string) => terminalInputEvents(terminal, generation, instance, host);
  return { open, start, input, host, terminal, destination, rival, source, target, leaseLife,
    state, effects, output, data, exits, attempts, user };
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
  assert.equal(f.effects.kills, 3);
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
