import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { IPty } from 'node-pty';
import { defaultPtySpawn, type PtySpawnFn } from '../../../desktop/src/main/terminal/ptyFactory.js';
import { resolveSshProgram, tmuxSessionName } from '../../../desktop/src/main/device-terminal-window/sshCommand.js';
import { createHostSshPool } from '../ssh/pool.js';
import { createDeviceTerminalExecutor, type DeviceTerminalExecutorOptions, type DeviceTerminalPorts } from './device-terminal-executor.js';

const KEEPALIVE = ['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'];

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

async function fixture(t: TestContext, native = false, options: DeviceTerminalExecutorOptions = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'device-terminal-'));
  const config = path.join(dir, 'config');
  await fs.writeFile(config, 'Host studio\n  HostName 127.0.0.1\n  User fixture\n');
  const account = { dataOwnerId: 'account', ownerGeneration: 7, canEnterApp: true };
  const pool = createHostSshPool({
    profileDir: dir, configFiles: { user: config, managed: path.join(dir, 'managed') },
    logger: { debug() {}, info() {}, warn() {}, error() {} }, db: () => ({ userId: account.dataOwnerId }),
    owner: () => account, profileHold: () => null, isOwnerBoundaryPending: () => false,
    holdGeneration: () => 1, requestWindow: async () => assert.fail('unexpected SSH dial'),
  });
  const opener = {}, terminal = {}, nextTerminal = {}, deviceId = 'other';
  const life = {
    opener: new AbortController(), window: new AbortController(),
    nextWindow: new AbortController(), device: new AbortController(), lease: new AbortController(),
  };
  const mutable = {
    leaseValid: true, recipientValid: true, originValid: true, recordId: deviceId,
    hostId: 'studio', alias: 'studio', windowDevice: deviceId, state: 'ready' as 'ready' | 'unavailable',
    beforeDevice: async () => {}, beforeWindow: async () => {}, duringSpawn: () => {},
  };
  const events: Array<{ instance: string; generation: number; chunk?: string; exit?: unknown }> = [];
  const calls = { commands: [] as string[][], writes: [] as string[], sizes: [] as number[][], kills: 0 };
  const callbacks: Array<{ data(value: string): void; exit(): void }> = [];
  const output = gate();
  const childExit = gate();
  let nativeChild: IPty | undefined;
  let nativeExited = false;
  const spawn: PtySpawnFn = (command, args, options) => {
    calls.commands.push([path.basename(command), ...args]);
    mutable.duringSpawn();
    if (native) {
      nativeChild = defaultPtySpawn(process.execPath, ['-e', 'process.stdout.write("child-ready"); process.stdin.resume();'], options);
      nativeChild.onExit(() => { nativeExited = true; childExit.release(); });
      return nativeChild;
    }
    const handlers = { data: (_value: string) => {}, exit: () => {} };
    callbacks.push(handlers);
    return {
      pid: 10,
      onData(cb: (value: string) => void) { handlers.data = cb; return { dispose() {} }; },
      onExit(cb: (event: { exitCode: number }) => void) { handlers.exit = () => cb({ exitCode: 0 }); return { dispose() {} }; },
      write(data: string) { calls.writes.push(data); }, resize(x: number, y: number) { calls.sizes.push([x, y]); },
      kill() { calls.kills++; },
    } as IPty;
  };
  function windowBinding(document: object, signal: AbortSignal) {
    return { owner: account.dataOwnerId, ownerGeneration: account.ownerGeneration,
      document, signal, deviceId: mutable.windowDevice, generation: 19,
      assertCurrent() { assert.ok(mutable.recipientValid); },
      deliver(event: { instance: string; generation: number; chunk?: string; exit?: unknown }) {
        events.push(event);
        if ('chunk' in event && event.chunk?.includes('child-ready')) output.release();
      },
    };
  }
  let currentWindow = { document: terminal, signal: life.window.signal as AbortSignal };
  const ports: DeviceTerminalPorts = {
    selfDeviceId: () => 'self', ssh: pool, spawn,
    captureOpener: () => ({
      owner: account.dataOwnerId, ownerGeneration: 7, document: opener, signal: life.opener.signal,
      assertCurrent() { assert.ok(mutable.originValid && account.ownerGeneration === 7); },
    }),
    captureLease: () => ({ signal: life.lease.signal, assertCurrent() { assert.ok(mutable.leaseValid); } }),
    captureDevice: async () => {
      await mutable.beforeDevice();
      const alias = mutable.alias;
      return { deviceId: mutable.recordId, hostId: mutable.hostId, alias, state: mutable.state,
        signal: life.device.signal, assertCurrent() { assert.equal(mutable.alias, alias); } };
    },
    handoff: async () => {
      await mutable.beforeWindow();
      return windowBinding(currentWindow.document, currentWindow.signal);
    },
  };
  const program = options.program ?? ((alias: string, tmuxSession: string | null) => resolveSshProgram(alias, {
    platform: 'linux', env: { PATH: '/usr/bin' }, exists: file => file === '/usr/bin/ssh',
    homeDir: dir, keepalive: true, tmuxSession,
  }));
  const executor = createDeviceTerminalExecutor(ports, { ...options, program });
  const open = (sender = opener) => executor.open(sender, { deviceId, name: 'fixture' });
  const start = (generation: number) => executor.start(terminal, generation, 80, 24);
  const rebind = (document: object, signal: AbortSignal) => { currentWindow = { document, signal }; };
  t.after(async () => {
    executor.dispose();
    if (nativeChild && !nativeExited) { nativeChild.kill(); await childExit.waiting; }
    await pool.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { executor, open, start, terminal, nextTerminal, opener, life, account, mutable, calls, callbacks, events,
    config, output, childExit, nativeExited: () => nativeExited, windowBinding, rebind };
}

test('device terminal opens without spawning and sends valid events once to the bound instance', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  assert.equal(f.calls.commands.length, 0);
  const id = await f.start(gen);
  assert.equal(await f.open(), gen);
  assert.deepEqual(f.calls.commands, [['ssh', ...KEEPALIVE, 'studio']]);
  for (const [sender, generation, instance] of [[{}, gen, id], [f.terminal, gen - 1, id], [f.terminal, gen, 'stale']] as const) {
    f.executor.write(sender, generation, instance, 'stale');
    f.executor.resize(sender, generation, instance, 77, 23);
  }
  f.executor.write(f.terminal, gen, id, 'x'.repeat(1024 * 1024 + 1));
  f.executor.write(f.terminal, gen, id, 'hello');
  f.executor.resize(f.terminal, gen, id, 1001, 0);
  f.executor.resize(f.terminal, gen, id, 90, 31);
  await Promise.resolve();
  assert.deepEqual(f.calls.writes, ['hello']);
  assert.deepEqual(f.calls.sizes, [[90, 31]]);
  f.callbacks[0].data('result');
  f.callbacks[0].exit();
  assert.deepEqual(f.events, [{ instance: id, generation: gen, chunk: 'result' },
    { instance: id, generation: gen, exit: { code: 0, signal: null } }]);
  assert.equal(f.calls.kills, 0);
});

test('device terminal rejects an unverified opener, device record, handoff or SSH configuration', async t => {
  const f = await fixture(t);
  await assert.rejects(f.open({}), /STALE/);
  f.mutable.recordId = 'different';
  await assert.rejects(f.open(), /SSH_NOT_READY/);
  f.mutable.recordId = 'other';
  f.mutable.state = 'unavailable';
  await assert.rejects(f.open(), /SSH_NOT_READY/);
  f.mutable.state = 'ready';
  f.mutable.hostId = 'new-host';
  await assert.rejects(f.open(), /SSH_NOT_READY/);
  f.mutable.hostId = 'studio';
  f.mutable.windowDevice = 'different';
  await assert.rejects(f.open(), /STALE/);
  f.mutable.windowDevice = 'other';
  const gen = await f.open();
  await fs.writeFile(f.config, 'Host studio\n  HostName 127.0.0.2\n');
  await assert.rejects(f.start(gen));
  assert.deepEqual(f.calls.commands, []);
});

test('device terminal rechecks the original writer and device after asynchronous discovery', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  await assert.rejects(f.executor.start(f.terminal, gen, -1, 0), /size/);
  await assert.rejects(f.executor.start(f.opener, gen, 80, 24), /STALE/);
  const old = await f.start(gen);
  f.mutable.beforeDevice = async () => { f.mutable.recordId = 'replacement'; };
  await assert.rejects(f.start(gen), /SSH_NOT_READY/);
  f.executor.write(f.terminal, gen, old, 'retired device');
  assert.deepEqual([f.calls.commands.length, f.calls.kills, ...f.calls.writes], [1, 1]);
  const next = await fixture(t);
  const newGeneration = await next.open();
  next.mutable.beforeDevice = async () => { next.mutable.leaseValid = false; };
  await assert.rejects(next.start(newGeneration));
  assert.equal(next.calls.commands.length, 0);
});

for (const source of ['opener', 'device', 'lease'] as const) {
  test('device terminal releases on ' + source + ' retirement and drops buffered input', async t => {
    const f = await fixture(t);
    const gen = await f.open();
    const id = await f.start(gen);
    f.executor.write(f.terminal, gen, id, 'pending');
    f.life[source].abort();
    assert.equal(f.calls.kills, 1);
    for (const controller of Object.values(f.life)) assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    f.executor.dispose();
    f.callbacks[0].data('late');
    await Promise.resolve();
    assert.deepEqual([f.calls.kills, ...f.calls.writes, ...f.events], [1]);
  });
}

test('device terminal detaches a refreshed window and replays bounded output without respawning', async t => {
  const f = await fixture(t, false, { outputBufferBytes: 24 });
  const gen = await f.open();
  const id = await f.start(gen);
  f.callbacks[0].data('a'.repeat(16));
  f.callbacks[0].data('b'.repeat(16));
  assert.equal(f.events.length, 2);
  f.events.length = 0;
  f.life.window.abort();
  assert.equal(f.calls.kills, 0);
  f.callbacks[0].data('c'.repeat(16));
  assert.deepEqual(f.events, []);
  const nextWindow = f.windowBinding(f.nextTerminal, f.life.nextWindow.signal);
  f.rebind(f.nextTerminal, f.life.nextWindow.signal);
  assert.equal(f.executor.reattach(f.terminal, nextWindow, gen, 100, 30), id);
  assert.equal(f.calls.commands.length, 1);
  assert.deepEqual(f.calls.sizes, [[100, 30]]);
  assert.deepEqual(f.events, [{ generation: gen, instance: id, chunk: 'b'.repeat(8) + 'c'.repeat(16) }]);
  f.executor.write(f.terminal, gen, id, 'old');
  f.executor.write(f.nextTerminal, gen, id, 'new');
  await Promise.resolve();
  assert.deepEqual(f.calls.writes, ['new']);
  f.callbacks[0].data('tail');
  assert.deepEqual(f.events.at(-1), { generation: gen, instance: id, chunk: 'tail' });
});

test('device terminal ends a detached terminal on exit or hard retirement', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  await f.start(gen);
  f.life.window.abort();
  assert.equal(f.calls.kills, 0);
  f.callbacks[0].exit();
  await assert.rejects(
    async () => f.executor.reattach(f.terminal, f.windowBinding(f.nextTerminal, f.life.nextWindow.signal), gen, 80, 24),
    /STALE/,
  );
  assert.equal(f.events.length, 0);
  const second = await fixture(t);
  await second.start(await second.open());
  second.life.window.abort();
  second.life.lease.abort();
  assert.equal(second.calls.kills, 1);
});

test('device terminal adds tmux retention only when requested with a safe session name', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  await f.start(gen);
  const id = await f.executor.start(f.terminal, gen, 80, 24, true);
  assert.ok(id);
  const args = f.calls.commands[1]!;
  assert.deepEqual(args.slice(0, 7), ['ssh', ...KEEPALIVE, '-tt', 'studio']);
  assert.equal(args.length, 8);
  assert.match(args[7]!, new RegExp('tmux new-session -A -s ' + tmuxSessionName('other', f.account.dataOwnerId) + '$'));
  assert.match(args[7]!, /^command -v tmux .* exit 127; \}; exec tmux/);
  assert.ok(!args[7]!.includes('\u001b'));
});

test('device terminal reports an alias-changed exit and kills the PTY when the target alias changes', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  const id = await f.start(gen);
  f.mutable.alias = 'renamed';
  f.callbacks[0].data('after');
  assert.deepEqual(f.events, [{ generation: gen, instance: id, exit: { code: null, signal: 'alias-changed' } }]);
  assert.equal(f.calls.kills, 1);
});

test('device terminal checks the account at native stdin flush and the recipient at output delivery', async t => {
  const f = await fixture(t);
  const g = await f.open();
  const id = await f.start(g);
  f.executor.write(f.terminal, g, id, 'pending');
  f.account.ownerGeneration++;
  await Promise.resolve();
  assert.deepEqual(f.calls.writes, []);
  const second = await fixture(t);
  await second.start(await second.open());
  second.mutable.recipientValid = false;
  second.callbacks[0].data('private output');
  second.callbacks[0].exit();
  assert.deepEqual(second.events, []);
});

test('device terminal retires a superseded start and only its replacement can send input', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  const first = await f.start(gen);
  const delayed = gate();
  f.mutable.beforeDevice = () => delayed.waiting;
  const staleStart = f.start(gen);
  f.mutable.beforeDevice = async () => {};
  const second = await f.start(gen);
  delayed.release();
  await assert.rejects(staleStart, /STALE/);
  assert.notEqual(first, second);
  f.executor.write(f.terminal, gen, first, 'old');
  f.executor.write(f.terminal, gen, second, 'new');
  f.callbacks[0].data('old output');
  await Promise.resolve();
  assert.deepEqual(f.calls.writes, ['new']);
  assert.deepEqual(f.events, []);
  assert.deepEqual([f.calls.commands.length, f.calls.kills], [2, 1]);
});

test('device terminal cleans a reentrant spawn and rejects a handoff completed after shutdown', async t => {
  const f = await fixture(t);
  const gen = await f.open();
  f.mutable.duringSpawn = () => f.life.window.abort();
  await assert.rejects(f.start(gen));
  assert.equal(f.calls.kills, 1);
  const late = await fixture(t);
  const entered = gate(), release = gate();
  late.mutable.beforeWindow = () => { entered.release(); return release.waiting; };
  const opening = late.open();
  await entered.waiting;
  late.executor.dispose();
  release.release();
  await assert.rejects(opening);
  assert.equal(getEventListeners(late.life.window.signal, 'abort').length, 0);
});

test('device terminal keeps a live local PTY child across a window refresh and closes it on dispose', { timeout: 30000 }, async t => {
  const f = await fixture(t, true);
  await f.start(await f.open());
  await f.output.waiting;
  f.life.window.abort();
  // real-wait: negative assertion that the PTY child survives the refresh detach
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.nativeExited(), false);
  f.executor.dispose();
  await f.childExit.waiting;
  assert.ok(f.nativeExited());
  assert.equal(f.calls.commands.length, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const proof = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
    assert.equal(proof.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
    assert.ok(proof.first.some((ms: number) => ms > 0));
    const begin = performance.now();
    await fs.writeFile(f.config, 'Host retired\n');
    const elapsed = performance.now() - begin;
    assert.ok(elapsed >= 1);
    t.diagnostic('slow-fs seed=' + proof.seed + ' write-ms=' + elapsed.toFixed(2) + ' delays-ms=' + proof.first.join(','));
  }
});
