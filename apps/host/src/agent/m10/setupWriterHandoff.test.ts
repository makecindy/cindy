import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

type Reply = { ok: true; value: unknown } | { ok: false; code: string };
type ApplyReply = { results: [string, string, string | null][]; progress: string[] };
const binding = { owner: 'owner-a', profile: 'profile-a', instance: 'host-1', document: 'doc-1' };

function account(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-writer-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start(t: TestContext, dir: string, role: 'desktop' | 'host') {
  const worker = new URL('../../test-support/setup-writer-process.ts', import.meta.url);
  const child: ChildProcess = fork(worker, [dir, role], {
    execArgv: [...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
      '--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const replies = new Map<number, (reply: Reply) => void>();
  const events: unknown[] = [];
  const waiting: ((message: unknown) => void)[] = [];
  child.on('message', (message: { id?: number; ready?: true }) => {
    if (typeof message.id === 'number') {
      const { id, ...reply } = message;
      return replies.get(id)?.(reply as unknown as Reply);
    }
    const next = waiting.shift();
    if (next) next(message); else events.push(message);
  });
  const event = () => events.length ? Promise.resolve(events.shift()) : new Promise(resolve => waiting.push(resolve));
  assert.deepEqual(await event(), { ready: true });
  let next = 0;
  const call = (command: Record<string, unknown>) => new Promise<Reply>(resolve => {
    const id = ++next;
    replies.set(id, resolve);
    child.send({ id, command });
  });
  const value = async <T>(command: Record<string, unknown>) => {
    const reply = await call(command);
    assert.ok(reply.ok, 'expected success, got ' + JSON.stringify(reply));
    return reply.value as T;
  };
  const refused = async (command: Record<string, unknown>, code = 'PRECONDITION_FAILED') => {
    assert.deepEqual(await call(command), { ok: false, code });
  };
  return { child, call, value, refused, event };
}

const record = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-writer.json'), 'utf8'));
const writes = (dir: string) => fs.existsSync(path.join(dir, 'writes.log'))
  ? fs.readFileSync(path.join(dir, 'writes.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

async function killed(proc: { child: ChildProcess }, dir: string, at: string) {
  const [code, signal] = await once(proc.child, 'exit') as [number | null, NodeJS.Signals | null];
  assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && signal === null && code === 1), String([code, signal]));
  assert.equal(fs.readFileSync(path.join(dir, 'killed-at'), 'utf8'), at);
}

test('desktop drains an in-flight apply before handing off, then the host alone writes', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const inFlight = desktop.call({ cmd: 'apply', keys: ['skill:alpha'], pause: true });
  assert.deepEqual(await desktop.event(), { at: 'in-apply' });
  const sealing = desktop.call({ cmd: 'seal', binding });
  await desktop.refused({ cmd: 'apply', keys: ['skill:beta'] });
  const host = await start(t, dir, 'host');
  await host.refused({ cmd: 'claim', binding, token: 'x'.repeat(43) });
  assert.equal(fs.existsSync(path.join(dir, 'setup-migration-writer.json')), false);
  await desktop.value({ cmd: 'go' });
  const first = await inFlight;
  assert.ok(first.ok);
  assert.deepEqual((first.value as ApplyReply).results, [['skill:alpha', 'done', null]]);
  const handoff = await sealing;
  assert.ok(handoff.ok, JSON.stringify(handoff));
  const { epoch, offer, token } = handoff.value as { epoch: number; offer: string; token: string };
  assert.deepEqual({ writer: record(dir).writer, epoch: record(dir).epoch, claimed: record(dir).claimed }, { writer: 'host', epoch: 1, claimed: false });
  assert.ok(!JSON.stringify(record(dir)).includes(token));
  await desktop.refused({ cmd: 'apply', keys: ['skill:beta'] });
  for (const wrong of [{ document: 'doc-2' }, { owner: 'owner-b' }, { profile: 'profile-b' }, { instance: 'host-2' }]) {
    await host.refused({ cmd: 'claim', binding: { ...binding, ...wrong }, token });
  }
  assert.equal(await host.value({ cmd: 'claim', binding, token }), epoch);
  await host.refused({ cmd: 'claim', binding, token });
  const second = await host.value<ApplyReply>({ cmd: 'apply', keys: ['skill:beta'] });
  assert.deepEqual(second.results, [['skill:beta', 'done', null]]);
  assert.ok(second.progress.includes('done'));
  await desktop.refused({ cmd: 'apply', keys: ['skill:beta'] });
  await desktop.refused({ cmd: 'withdraw', offer });
  await desktop.refused({ cmd: 'recover', owner: 'owner-a', profile: 'profile-a' });
  assert.deepEqual(writes(dir), [{ role: 'desktop', entry: 'alpha' }, { role: 'host', entry: 'beta' }]);
  await host.value({ cmd: 'release' });
  assert.deepEqual(record(dir), { writer: 'desktop', epoch: 2 });
  await host.refused({ cmd: 'apply', keys: ['skill:beta'] });
  const back = await desktop.value<ApplyReply>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(back.results, []);
  assert.equal(writes(dir).length, 2);
});

test('a hold or lost admission stops the host without returning writes to the desktop', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const { token } = await desktop.value<{ token: string }>({ cmd: 'seal', binding });
  const host = await start(t, dir, 'host');
  await host.value({ cmd: 'claim', binding, token });
  await host.value({ cmd: 'hold' });
  await host.refused({ cmd: 'apply', keys: ['skill:alpha'] }, 'HOST_HOLD');
  await host.refused({ cmd: 'release' }, 'HOST_HOLD');
  await desktop.refused({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(writes(dir), []);
  assert.equal(record(dir).claimed, true);
});

test('a handoff reply lost after sealing is reclaimed by the restarted desktop only for the same account', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  await desktop.value({ cmd: 'die', at: 'after-seal' });
  void desktop.call({ cmd: 'seal', binding });
  await killed(desktop, dir, 'after-seal');
  assert.deepEqual({ writer: record(dir).writer, claimed: record(dir).claimed }, { writer: 'host', claimed: false });
  const restarted = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await host.refused({ cmd: 'claim', binding, token: 'A'.repeat(43) });
  await restarted.refused({ cmd: 'withdraw', offer: 'a'.repeat(64) });
  await restarted.refused({ cmd: 'recover', owner: 'owner-b', profile: 'profile-a' });
  assert.deepEqual({ writer: record(dir).writer, epoch: record(dir).epoch }, { writer: 'host', epoch: 1 });
  const done = await restarted.value<ApplyReply>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(done.results, [['skill:alpha', 'done', null]]);
  assert.deepEqual(record(dir), { writer: 'desktop', epoch: 2 });
  assert.deepEqual(writes(dir), [{ role: 'desktop', entry: 'alpha' }]);
});

test('a host that crashes after claiming keeps the role until the desktop ends that request, then only the desktop writes', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const { offer, token } = await desktop.value<{ offer: string; token: string }>({ cmd: 'seal', binding });
  const host = await start(t, dir, 'host');
  await host.value({ cmd: 'die', at: 'after-claim' });
  void host.call({ cmd: 'claim', binding, token });
  await killed(host, dir, 'after-claim');
  assert.equal(record(dir).claimed, true);
  const again = await start(t, dir, 'host');
  await again.refused({ cmd: 'claim', binding, token });
  await again.refused({ cmd: 'claim', binding: { ...binding, instance: 'host-2' }, token });
  await again.refused({ cmd: 'apply', keys: ['skill:alpha'] }, 'ERR_ASSERTION');
  await desktop.refused({ cmd: 'withdraw', offer });
  await desktop.refused({ cmd: 'recover', owner: 'owner-a', profile: 'profile-a' });
  await desktop.refused({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(writes(dir), []);
  await desktop.value({ cmd: 'settled', offer });
  const back = await desktop.value<ApplyReply>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(back.results, [['skill:alpha', 'done', null]]);
  assert.deepEqual(record(dir), { writer: 'desktop', epoch: 2 });
  await again.refused({ cmd: 'claim', binding, token });
  await again.refused({ cmd: 'apply', keys: ['skill:beta'] }, 'ERR_ASSERTION');
  assert.deepEqual(writes(dir), [{ role: 'desktop', entry: 'alpha' }]);
});

test('a desktop never reclaims the role while a host run holds the ledger', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const { offer, token } = await desktop.value<{ offer: string; token: string }>({ cmd: 'seal', binding });
  const host = await start(t, dir, 'host');
  await host.value({ cmd: 'claim', binding, token });
  const running = host.call({ cmd: 'apply', keys: ['skill:beta'], pause: true });
  assert.deepEqual(await host.event(), { at: 'in-apply' });
  await desktop.value({ cmd: 'settled', offer });
  await desktop.refused({ cmd: 'apply', keys: ['skill:alpha'] });
  await desktop.refused({ cmd: 'recover', owner: 'owner-a', profile: 'profile-a' });
  assert.equal(record(dir).claimed, true);
  await host.value({ cmd: 'go' });
  const done = await running;
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual((done.value as ApplyReply).results, [['skill:beta', 'done', null]]);
  await host.value({ cmd: 'release' });
  assert.deepEqual(record(dir), { writer: 'desktop', epoch: 2 });
  assert.deepEqual(writes(dir), [{ role: 'host', entry: 'beta' }]);
});

test('holding the ledger lock or a dead desktop lock never grants the host the writer role', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  await desktop.value({ cmd: 'die', at: 'after-seal' });
  const inFlight = desktop.call({ cmd: 'apply', keys: ['skill:alpha'], pause: true });
  assert.deepEqual(await desktop.event(), { at: 'in-apply' });
  desktop.child.kill('SIGKILL');
  await once(desktop.child, 'exit');
  void inFlight;
  const lock = path.join(dir, 'setup-migration-apply.json.lock');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, past, past);
  const host = await start(t, dir, 'host');
  for (const token of ['B'.repeat(43), 'C'.repeat(43)]) await host.refused({ cmd: 'claim', binding, token });
  await host.refused({ cmd: 'apply', keys: ['skill:alpha'] }, 'ERR_ASSERTION');
  assert.equal(fs.existsSync(path.join(dir, 'setup-migration-writer.json')), false);
  assert.deepEqual(writes(dir), []);
});

test('a host killed while handing the role back keeps the claimed record until the desktop ends that request', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const { offer, token } = await desktop.value<{ offer: string; token: string }>({ cmd: 'seal', binding });
  const host = await start(t, dir, 'host');
  await host.value({ cmd: 'claim', binding, token });
  await host.value({ cmd: 'die', at: 'in-release' });
  void host.call({ cmd: 'release' });
  await killed(host, dir, 'in-release');
  assert.equal(record(dir).claimed, true);
  assert.equal(fs.existsSync(path.join(dir, 'setup-migration-writer.json.bak')), false);
  await desktop.refused({ cmd: 'apply', keys: ['skill:alpha'] });
  await desktop.refused({ cmd: 'recover', owner: 'owner-a', profile: 'profile-a' });
  const again = await start(t, dir, 'host');
  await again.refused({ cmd: 'claim', binding, token });
  await again.refused({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(writes(dir), []);
  await desktop.value({ cmd: 'settled', offer });
  await desktop.refused({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.equal(record(dir).claimed, true);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, 'setup-migration-apply.json.lock'), past, past);
  const back = await desktop.value<ApplyReply>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(back.results, [['skill:alpha', 'done', null]]);
  assert.deepEqual(record(dir), { writer: 'desktop', epoch: 2 });
  assert.deepEqual(writes(dir), [{ role: 'desktop', entry: 'alpha' }]);
});
