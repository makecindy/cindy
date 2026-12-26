import { hostMaintenanceSources } from './maintenance-drain.ts';
import { idleMaintenanceSources } from './test-support/maintenance-activity.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createHostWindowTerminal } from './window-terminal.ts';
import { routeHostTerminal } from './ipc-bindings/terminal.ts';
import { createHostServer } from './server.mjs';
import { createHostService } from './service.mjs';
import type { AddressInfo } from 'node:net';
import type { IPty } from 'node-pty';
import type { PtySpawnFn } from '../../desktop/src/main/terminal/ptyFactory.js';
import type { PtyOutput, PtySnapshot } from '../../desktop/src/main/terminal/ptyManager.js';

type OwnerStamp = ReturnType<typeof stamp>;
type FixtureBody = {
  owner?: OwnerStamp;
  [key: string]: unknown;
};
type FixturePty = Pick<IPty, 'pid' | 'onData' | 'onExit' | 'write' | 'resize' | 'kill'> & {
  lastWrite: Parameters<IPty['write']>[0];
  size: { cols: number; rows: number } | null;
  killed: boolean;
  emit(value: string): void;
  exit(code: number): void;
};
type ShutdownResult = { complete: boolean; stopped: number };

const stamp = (dataOwnerId: string, ownerGeneration = 1) => ({ dataOwnerId, ownerGeneration });


function fakeSpawn() {
  const sessions = new Map<string, FixturePty>();
  const spawn: PtySpawnFn = (command, _args, _options) => {
    const data = new Set<Parameters<IPty['onData']>[0]>();
    const exits = new Set<Parameters<IPty['onExit']>[0]>();
    const pty: FixturePty = {
      pid: 9001,
      onData(listener) { data.add(listener); return { dispose: () => data.delete(listener) }; },
      onExit(listener) { exits.add(listener); return { dispose: () => exits.delete(listener) }; },
      write(value) { pty.lastWrite = value; },
      resize(cols, rows) { pty.size = { cols, rows }; },
      kill() { pty.killed = true; for (const listener of exits) listener({ exitCode: 0, signal: 0 }); },
      emit(value) { for (const listener of data) listener(value); },
      exit(code) { for (const listener of exits) listener({ exitCode: code, signal: 0 }); },
      lastWrite: '', size: null, killed: false,
    };
    sessions.set(command, pty);
    return pty as unknown as IPty;
  };
  return { spawn, sessions };
}

test('Host window terminal keeps one PTY across attach, rejects hold creates, and stops on shutdown', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let owner = 'owner-a';
  let held = false;
  const events: Record<string, unknown>[] = [];
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({
    currentOwner: () => owner,
    currentRevision: () => '1',
    held: () => held,
    defaultCwd: () => root,
    prefsFile: path.join(root, 'terminal-prefs.json'),
    publish: event => events.push(event),
    spawn: fake.spawn,
  });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp(owner), ...body });
  const created = await invoke('/api/terminal/create', { id: 'tab-1', cwd: root }) as PtySnapshot;
  assert.equal(created.id, 'tab-1');
  const pty = [...fake.sessions.values()][0];
  pty.emit('hello');
  assert.equal(events.at(-1)!.type, 'terminal_data');
  await invoke('/api/terminal/write', { id: 'tab-1', data: 'x' });
  assert.equal(pty.lastWrite, 'x');
  await invoke('/api/terminal/resize', { id: 'tab-1', cols: 100, rows: 40 });
  assert.deepEqual(pty.size, { cols: 100, rows: 40 });
  held = true;
  await assert.rejects(invoke('/api/terminal/create', { id: 'tab-2', cwd: root }), /TERMINAL_SCOPE_CHANGED/);
  const stopped = await invoke('/api/terminal/shutdown', { before: Date.now() }) as ShutdownResult;
  assert.equal(stopped.complete, true);
  assert.equal(events.some(event => event.type === 'terminal_exit'), true);
  assert.equal(stopped.complete, true);
  owner = 'owner-b';
  assert.deepEqual(await invoke('/api/terminal/list'), []);
});

test('Host terminal isolates an old owner and keeps reads bounded', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let owner = 'owner-a'; let revision = '1'; let held = false;
  const fake = fakeSpawn(); const terminal = createHostWindowTerminal({ currentOwner: () => owner, currentRevision: () => revision,
    held: () => held, defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp(owner, Number(revision)), ...body });
  await invoke('/api/terminal/create', { id: 'tab', cwd: root });
  const pty = [...fake.sessions.values()][0]; pty.emit('a'.repeat(400 * 1024));
  owner = 'owner-b'; revision = '1';
  await assert.rejects(invoke('/api/terminal/write', {
    id: 'tab', data: 'stale', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  }), /TERMINAL_SCOPE_CHANGED/);
  assert.deepEqual(await invoke('/api/terminal/list'), []);
  assert.equal(pty.killed, true);
  await assert.rejects(invoke('/api/terminal/write', { id: 'tab', data: 'x' }), /TERMINAL_NOT_FOUND/);
  await assert.rejects(invoke('/api/terminal/read', { id: 'tab', cursor: 0 }), /TERMINAL_NOT_FOUND/);
});

test('Host terminal hold allows stop but rejects creation and preference writes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-hold-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let held = false; const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => held,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp('owner'), ...body });
  await invoke('/api/terminal/create', { id: 'tab', cwd: root }); held = true;
  const before = [...fake.sessions.values()][0];
  assert.equal((await invoke('/api/terminal/list') as PtySnapshot[]).length, 1);
  assert.equal(before.killed, false);
  await assert.rejects(invoke('/api/terminal/create', { id: 'new', cwd: root }), /TERMINAL_SCOPE_CHANGED/);
  await assert.rejects(invoke('/api/terminal/set-default-shell-pref', { value: 'bash' }), /TERMINAL_SCOPE_CHANGED/);
  await invoke('/api/terminal/stop', { id: 'tab' });
  await invoke('/api/terminal/dispose', { id: 'tab' });
  assert.equal(fs.existsSync(path.join(root, 'prefs.json')), false);
});

test('Host terminal retains a running PTY through disconnect and replays bounded output on attach', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-replay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp('owner'), ...body });
  await invoke('/api/terminal/create', { id: 'tab', cwd: root });
  const pty = [...fake.sessions.values()][0];
  pty.emit('during-disconnect\n');
  assert.equal((await invoke('/api/terminal/list') as PtySnapshot[]).length, 1);
  const replay = await invoke('/api/terminal/read', { id: 'tab', cursor: 0 }) as PtyOutput;
  assert.equal(replay.chunks.map(chunk => chunk.data).join(''), 'during-disconnect\n');
  await invoke('/api/terminal/dispose', { id: 'tab' });
});

test('a fresh window can attach to retained running and exited PTYs at capacity without the original cwd', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-reattach-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = fs.mkdtempSync(path.join(root, 'workspace-'));
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  t.after(() => terminal.service.disposeScoped());
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp('owner'), ...body });
  const create = (id: string) => invoke('/api/terminal/create', { id, cwd }) as Promise<PtySnapshot>;
  const exited = await create('exited');
  const pty = [...fake.sessions.values()][0];
  pty.emit('final output');
  pty.exit(13);
  const running = await create('running');
  for (const index of Array.from({ length: 9 }, (_, index) => index)) await create('running-' + index);
  const createNewTab = () => routeHostTerminal({
    pathname: '/api/terminal/create', body: { id: 'new', cwd, owner: stamp('owner') },
    trustedNativeClient: true, held: false, service: terminal,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await createNewTab();
    assert.deepEqual(reply.finalizeReply!(), {
      status: 409,
      body: { error: 'TERMINAL_JOB_LIMIT', message: 'TERMINAL_JOB_LIMIT' },
    });
    const jobs = await invoke('/api/terminal/list') as PtySnapshot[];
    assert.equal(jobs.filter(job => job.status !== 'exited').length, 10);
  }
  await invoke('/api/terminal/dispose', { id: 'running-0' });
  const recovered = await createNewTab();
  assert.equal(recovered.status, 200);
  assert.equal((recovered.body as PtySnapshot).id, 'new');
  fs.rmdirSync(cwd);
  assert.deepEqual(await create('running'), running);
  const reattached = await create('exited');
  assert.equal(reattached.generation, exited.generation);
  assert.equal(reattached.status, 'exited');
  const replay = await invoke('/api/terminal/read', { id: exited.id, cursor: 0, generation: exited.generation }) as PtyOutput;
  assert.deepEqual(replay.chunks, [{ sequence: 1, data: 'final output' }]);
  assert.deepEqual(replay.exit, { code: 13, signal: '0' });
});

test('Host terminal replay is capped and reports a reset for an expired cursor', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-ring-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp('owner'), ...body });
  await invoke('/api/terminal/create', { id: 'tab', cwd: root });
  [...fake.sessions.values()][0].emit('x'.repeat(400 * 1024));
  const replay = await invoke('/api/terminal/read', { id: 'tab', cursor: 0 }) as PtyOutput;
  assert.equal(replay.resetRequired, true);
  assert.equal(replay.chunks.reduce((bytes, chunk) => bytes + Buffer.byteLength(chunk.data), 0) <= 64 * 1024, true);
  assert.equal(replay.cursor > 0, true);
  await invoke('/api/terminal/dispose', { id: 'tab' });
});

test('owner teardown stops the old PTY and a stale shutdown marker never stops the replacement', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-marker-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let owner = 'owner-a'; let revision = '1';
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => owner, currentRevision: () => revision,
    held: () => false, defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp(owner, Number(revision)), ...body });
  await invoke('/api/terminal/create', { id: 'old', cwd: root });
  const old = [...fake.sessions.values()][0];
  terminal.service.disposeScoped();
  assert.equal(old.killed, true);
  owner = 'owner-b'; revision = '2';
  const staleShutdown = { owner: stamp('owner-a'), before: Date.now() + 1 };
  assert.deepEqual(await invoke('/api/terminal/shutdown', staleShutdown), { stopped: 0, complete: true });
  await invoke('/api/terminal/create', { id: 'new', cwd: root });
  const current = [...fake.sessions.values()].find(session => !session.killed);
  assert.ok(current);
  const result = await invoke('/api/terminal/shutdown', staleShutdown);
  assert.deepEqual(result, { stopped: 0, complete: true });
  assert.equal(current.killed, false);
});

test('Host terminal owner boundary disposes all active PTYs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-terminal-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  const invoke = (route: string, body: FixtureBody = {}) => terminal.invoke(route, { owner: stamp('owner'), ...body });
  await invoke('/api/terminal/create', { id: 'tab', cwd: root });
  const pty = [...fake.sessions.values()][0];
  terminal.service.disposeScoped();
  assert.equal(pty.killed, true);
  assert.deepEqual(await invoke('/api/terminal/list'), []);
});

test('window terminal HTTP distinguishes a missing session from invalid or stale owner stamps', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const windowTerminal = createHostWindowTerminal({
    currentOwner: () => 'owner', currentRevision: () => '2', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn,
  });
  t.after(() => windowTerminal.service.disposeScoped());
  const server = createHostServer({ token: 'fixture-token', instanceId: 'fixture-host', windowTerminal });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = async (route: string, owner?: OwnerStamp) => {
    const response = await fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/terminal/' + route, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-token', 'x-cindy-host-instance': 'fixture-host', 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'same-tab', cwd: root, owner }),
    });
    return [response.status, await response.json()];
  };
  for (const owner of [undefined, stamp('owner', -1), stamp('', 2)]) {
    const [status, body] = await request('create', owner);
    assert.equal(status, 400);
    assert.equal(body.error, 'INVALID_PARAMS');
  }
  const [status, body] = await request('create', stamp('owner', 1));
  assert.equal(status, 409);
  assert.equal(body.error, 'OWNER_CHANGED');
  assert.equal(fake.sessions.size, 0);
  assert.deepEqual(await request('restart', stamp('owner', 2)), [404, { error: 'TERMINAL_NOT_FOUND' }]);
  assert.equal((await request('create', stamp('owner', 2)))[0], 200);
});

const replyTransitions = ['enter hold', 'leave hold', 'cycle hold', 'change owner', 'advance generation'] as const;

async function assertTerminalReply(t: TestContext, transition: typeof replyTransitions[number]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-reply-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let holdGeneration = 1;
  let held = transition === 'leave hold';
  let activeOwner = 'owner';
  let revision = '1';
  const owner = stamp('owner');
  const fake = fakeSpawn();
  const windowTerminal = createHostWindowTerminal({ currentOwner: () => activeOwner, currentRevision: () => revision, held: () => held,
    holdGeneration: () => holdGeneration, defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  t.after(() => windowTerminal.service.disposeScoped());
  const initiallyHeld = held;
  held = false;
  await windowTerminal.invoke('/api/terminal/create', { owner, id: 'tab', cwd: root });
  held = initiallyHeld;
  [...fake.sessions.values()][0].emit('retained output');
  const routed = createHostService({ windowTerminal });
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const server = createHostServer({ token: 'fixture-token', instanceId: 'fixture-host',
    service: async (...args: Parameters<typeof routed>) => {
      const result = await routed(...args);
      captured.resolve();
      await release.promise;
      return result;
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { release.resolve(); server.closeAllConnections(); server.close(); });
  const responsePromise = fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/terminal/read', {
    method: 'POST', headers: { authorization: 'Bearer fixture-token', 'x-cindy-host-instance': 'fixture-host', 'content-type': 'application/json' },
    body: JSON.stringify({ owner, id: 'tab' }),
  });
  await captured.promise;
  if (transition === 'change owner') activeOwner = 'next-owner';
  else if (transition === 'advance generation') revision = '2';
  else {
    held = !held;
    holdGeneration++;
    if (transition === 'cycle hold') {
      held = !held;
      holdGeneration++;
    }
  }
  release.resolve();
  const response = await responsePromise;
  if (transition === 'change owner' || transition === 'advance generation') {
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'owner_scope_changed' });
  } else {
    assert.equal(response.status, 200);
    const output = await response.json() as PtyOutput;
    assert.deepEqual(output.chunks.map(chunk => chunk.data), ['retained output']);
  }
}

for (const transition of replyTransitions) {
  test(`HTTP rechecks terminal output before writing the reply: ${transition}`, t => assertTerminalReply(t, transition));
}

test('late old-owner start leaves the new generation of the same tab alive', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-late-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blockedCwd = fs.mkdtempSync(path.join(root, 'blocked-'));
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const realpath = fsp.realpath;
  t.mock.method(fsp, 'realpath', async (candidate: string) => {
    if (candidate === blockedCwd) {
      entered.resolve();
      await release.promise;
    }
    return realpath(candidate);
  });
  let owner = stamp('old');
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({
    currentOwner: () => owner.dataOwnerId, currentRevision: () => String(owner.ownerGeneration),
    held: () => false, defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn,
  });
  t.after(() => terminal.service.disposeScoped());
  const oldRequest = terminal.invoke('/api/terminal/create', { id: 'same-tab', cwd: blockedCwd, owner });
  const rejected = assert.rejects(oldRequest, /OWNER_CHANGED/);
  await entered.promise;
  owner = stamp('new', 2);
  terminal.service.disposeScoped();
  const next = await terminal.invoke('/api/terminal/create', { id: 'same-tab', cwd: root, owner }) as PtySnapshot;
  release.resolve();
  await rejected;
  assert.equal([...fake.sessions.values()][0].killed, false);
  assert.equal((await terminal.invoke('/api/terminal/list', { owner }) as PtySnapshot[])[0].generation, next.generation);
});

test('same-owner legacy shutdown receipt completes with only a later PTY running', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-cutoff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const owner = stamp('owner');
  const terminal = createHostWindowTerminal({
    currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn,
  });
  t.after(() => terminal.service.disposeScoped());
  const session = await terminal.invoke('/api/terminal/create', { id: 'later', cwd: root, owner }) as PtySnapshot;
  const result = await terminal.invoke('/api/terminal/shutdown', { before: session.startedAt - 1, owner });
  assert.deepEqual(result, { stopped: 0, complete: true });
  assert.equal([...fake.sessions.values()][0].killed, false);
});

test('close, stop and shutdown cancel in-flight starts without cancelling a later request', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-cancel-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blockedCwd = fs.mkdtempSync(path.join(root, 'blocked-'));
  const realpath = fsp.realpath;
  let barrier: { entered: ReturnType<typeof Promise.withResolvers<void>>; release: ReturnType<typeof Promise.withResolvers<void>> };
  t.mock.method(fsp, 'realpath', async (candidate: string) => {
    if (candidate === blockedCwd) {
      const { entered, release } = barrier;
      entered.resolve();
      await release.promise;
    }
    return realpath(candidate);
  });
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  t.after(() => terminal.service.disposeScoped());
  const invoke = (route: string, payload: FixtureBody = {}) => terminal.invoke('/api/terminal/' + route, { owner: stamp('owner'), ...payload });
  for (const route of ['dispose', 'stop', 'shutdown']) {
    barrier = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const old = assert.rejects(invoke('create', { id: route, cwd: blockedCwd }), /TERMINAL_NOT_FOUND/);
    await barrier.entered.promise;
    await invoke(route, { id: route, before: Date.now() });
    const replacement = await invoke('create', { id: route, cwd: root }) as PtySnapshot;
    barrier.release.resolve();
    await old;
    const sessions = await invoke('list') as PtySnapshot[];
    assert.deepEqual(sessions.map(item => item.generation), [replacement.generation]);
    await invoke('dispose', { id: route });
  }
});

test('restarted window terminal survives eviction of old settled output', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-generation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn });
  t.after(() => terminal.service.disposeScoped());
  const invoke = (route: string, id: string) => terminal.invoke('/api/terminal/' + route, { owner: stamp('owner'), id, cwd: root });
  await invoke('create', 'restarted');
  [...fake.sessions.values()][0].exit(0);
  const current = await invoke('restart', 'restarted') as PtySnapshot;
  const running = [...fake.sessions.values()][0];
  for (let index = 0; index <= 100; index++) {
    await invoke('create', 'exit-' + index);
    [...fake.sessions.values()][0].exit(0);
  }
  assert.equal(running.killed, false);
  const sessions = await invoke('list', 'restarted') as PtySnapshot[];
  assert.equal(sessions.length, 101);
  assert.equal(sessions.find(session => session.id === 'restarted')?.generation, current.generation);
  assert.equal(sessions.some(session => session.id === 'exit-0'), false);
});

test('fresh window PTY merges only the Host-selected worktree environment', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const environments: NodeJS.ProcessEnv[] = [];
  const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {},
    environment: { CINDY_TEST_BASE: 'host', UNITY_PROJECT_PATH: 'base' },
    environmentForCwd: cwd => cwd === root ? { UNITY_PROJECT_PATH: 'worktree' } : undefined,
    spawn: (command, args, options) => { environments.push(options.env ?? {}); return fake.spawn(command, args, options); } });
  t.after(() => terminal.service.disposeScoped());
  const request = { owner: stamp('owner'), id: 'tab', cwd: root, env: { UNITY_PROJECT_PATH: 'untrusted' } };
  await terminal.invoke('/api/terminal/create', request);
  await terminal.invoke('/api/terminal/create', request);
  [...fake.sessions.values()][0].exit(0);
  await terminal.invoke('/api/terminal/restart', request);
  assert.deepEqual(environments.map(env => [env.CINDY_TEST_BASE, env.UNITY_PROJECT_PATH]), [['host', 'worktree'], ['host', 'worktree']]);
});

test('window PTY normalizes the inherited locale before applying explicit worktree overrides', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-locale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const normalize = process.platform === 'darwin';
  const cases = [
    { inherited: { LANG: 'zh_CN.UTF-8', LC_CTYPE: 'C' }, expected: normalize ? 'UTF-8' : 'C' },
    { inherited: { LANG: 'POSIX' }, expected: normalize ? 'UTF-8' : undefined },
    { inherited: { LANG: 'zh_CN.UTF-8' }, expected: undefined },
    { inherited: { LANG: 'zh_CN.UTF-8', LC_CTYPE: 'C', LC_ALL: 'POSIX' }, expected: 'C' },
    { inherited: { LANG: 'zh_CN.UTF-8', LC_CTYPE: 'C' }, override: { LC_CTYPE: 'POSIX' }, expected: 'POSIX' },
  ];
  for (const { inherited, override, expected } of cases) {
    const fake = fakeSpawn();
    const environment = Object.freeze({ ...inherited });
    const environments: NodeJS.ProcessEnv[] = [];
    const terminal = createHostWindowTerminal({ currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
      defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, environment,
      environmentForCwd: () => override,
      spawn: (command, args, options) => { environments.push(options.env ?? {}); return fake.spawn(command, args, options); } });
    try {
      const request = { owner: stamp('owner'), id: 'tab', cwd: root };
      await terminal.invoke('/api/terminal/create', request);
      [...fake.sessions.values()][0].exit(0);
      await terminal.invoke('/api/terminal/restart', request);
      assert.deepEqual(environments.map(env => [env.LANG, env.LC_ALL, env.LC_CTYPE]), [
        [inherited.LANG, inherited.LC_ALL, expected], [inherited.LANG, inherited.LC_ALL, expected],
      ], JSON.stringify({ inherited, override }));
    } finally {
      terminal.service.disposeScoped();
    }
  }
});

test('window terminal replay returns the current PTY grid even for read-only recovery', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-terminal-snapshot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  let held = false;
  const terminal = createHostWindowTerminal({
    currentOwner: () => 'owner', currentRevision: () => '1', held: () => held,
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs.json'), publish() {}, spawn: fake.spawn,
  });
  t.after(() => terminal.service.disposeScoped());
  const invoke = (route: string, body?: FixtureBody) => terminal.invoke(route, { id: 'tab', owner: stamp('owner'), ...body });
  const old = await invoke('/api/terminal/create', { cwd: root, cols: 100, rows: 40 }) as PtySnapshot;
  [...fake.sessions.values()][0].exit(7);
  const replacement = await invoke('/api/terminal/restart') as PtySnapshot;
  await invoke('/api/terminal/resize', { cols: 132, rows: 36 });
  const pty = [...fake.sessions.values()][0];
  pty.emit('new output');
  pty.exit(9);
  held = true;
  const cursor = { cursor: 4, generation: old.generation };
  const page = await invoke('/api/terminal/read', cursor) as PtyOutput;
  assert.notEqual(page.generation, old.generation);
  assert.equal(page.generation, replacement.generation);
  assert.equal(page.exit!.code, 9);
  assert.deepEqual(page.chunks, [{ sequence: 1, data: 'new output' }]);
  assert.deepEqual(page.session, {
    shellId: replacement.shellId, shellDisplayName: replacement.shellDisplayName, pid: replacement.pid,
    cols: 132, rows: 36,
  });
  const next = await invoke('/api/terminal/read', { cursor: page.cursor, generation: page.generation }) as PtyOutput;
  assert.equal(next.resetRequired, false);
  assert.deepEqual(next.session, page.session);
  assert.equal(fs.existsSync(path.join(root, 'prefs.json')), false);
});

test('maintenance checks a window PTY at spawn, preserves existing PTYs and permits explicit close', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'maintenance-terminal-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const fake = fakeSpawn();
  let closed = false;
  const term = createHostWindowTerminal({
    currentOwner: () => 'owner', currentRevision: () => '1', held: () => false,
    assertNewWork() { if (closed) throw Error('maintenance'); },
    defaultCwd: () => root, prefsFile: path.join(root, 'prefs'), publish() {}, spawn: fake.spawn,
  });
  const call = (route: string, id: string) => term.invoke('/api/terminal/' + route, { id, cwd: root, owner: stamp('owner') });
  await call('create', 'old');
  const pending = call('create', 'new');
  closed = true;
  await assert.rejects(pending, /maintenance/);
  assert.equal(term.service.maintenanceActiveCount(), 1);
  const [pty] = fake.sessions.values();
  assert.equal(pty!.killed, false);
  await call('stop', 'old');
  assert.equal(term.service.maintenanceActiveCount(), 0);
  await assert.rejects(call('restart', 'old'), /maintenance/);
  await assert.rejects(
    term.invoke('/api/terminal/set-default-shell-pref', { value: 'auto', owner: stamp('owner') }),
    /maintenance/,
  );
  closed = false;
  await call('create', 'dying');
  const retiring = [...fake.sessions.values()].at(-1)!;
  let kills = 0;
  retiring.kill = () => { kills++; };
  term.service.disposeScoped();
  assert.equal(kills, 1);
  assert.equal(term.service.maintenanceActiveCount(), 1);
  assert.equal(hostMaintenanceSources({ ...idleMaintenanceSources(),
    terminal: () => term.service.maintenanceActiveCount() }).terminal(), 1);
  assert.equal(hostMaintenanceSources(
    idleMaintenanceSources(),
    undefined,
    { terminal: () => term.service.maintenanceActiveCount() },
  ).terminal(), 1);
  retiring.exit(0);
  assert.equal(term.service.maintenanceActiveCount(), 0);
  assert.equal(hostMaintenanceSources({ ...idleMaintenanceSources(),
    terminal: () => term.service.maintenanceActiveCount() }).terminal(), null);
  assert.equal(hostMaintenanceSources(
    idleMaintenanceSources(),
    undefined,
    { terminal: () => term.service.maintenanceActiveCount() },
  ).terminal(), 0);
});
