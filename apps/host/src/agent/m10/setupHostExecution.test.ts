import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setupMigrationStateStore } from './deviceSetupMigration.js';

type Reply = { ok: true; value: unknown } | { ok: false; code: string };
type Op = Record<string, unknown>;
const binding = { owner: 'owner-a', profile: 'profile-a', instance: 'host-1', document: 'doc-1' };

function account(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'setup-host-run-')));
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
  const windows: ((op: { seq: number; op: Op }) => void)[] = [];
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  child.on('message', (message: { id?: number; ready?: true; window?: { seq: number; op: Op } }) => {
    if (typeof message.id === 'number') {
      const { id, ...reply } = message;
      return replies.get(id)?.(reply as unknown as Reply);
    }
    if (message.window) for (const listener of windows) listener(message.window);
    if (message.ready) ready();
  });
  await started;
  let next = 0;
  const call = (command: Op) => new Promise<Reply>(resolve => {
    const id = ++next;
    replies.set(id, resolve);
    child.send({ id, command });
  });
  const value = async <T>(command: Op) => {
    const reply = await call(command);
    assert.ok(reply.ok, 'expected success, got ' + JSON.stringify(reply));
    return reply.value as T;
  };
  return { child, call, value, onWindow: (listener: (op: { seq: number; op: Op }) => void) => windows.push(listener) };
}

type Proc = Awaited<ReturnType<typeof start>>;

function relay(host: Proc, desktop: Proc, intercept?: (op: Op) => Promise<Reply | undefined> | Reply | undefined) {
  const seen: string[] = [];
  host.onWindow(async ({ seq, op }) => {
    seen.push(String(op.action));
    const reply = await intercept?.(op) ?? await desktop.call({ cmd: 'answer', op });
    if (host.child.connected) host.child.send({ windowReply: { seq, ...reply } });
  });
  return seen;
}

const role = (dir: string) => {
  const file = path.join(dir, 'setup-migration-writer.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};
const lines = (dir: string, name: string) => fs.existsSync(path.join(dir, name))
  ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

test('the original window hands one local skill to the host, which imports it, reports progress and the summary, then hands back', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding });
  const seen = relay(host, desktop);
  assert.deepEqual(await host.value({ cmd: 'run', planId: 'plan-1', binding }), [['skill:gamma', 'done', null]]);
  assert.deepEqual(seen.slice(0, 2), ['capabilities', 'handoff']);
  assert.ok(seen.includes('check') && seen.at(-1) === 'finished');
  assert.deepEqual(lines(dir, 'writes.log'), [{ role: 'host', entry: 'gamma' }]);
  assert.deepEqual(lines(dir, 'transfers.log'), [{ role: 'host', skills: ['gamma'] }]);
  const progress = lines(dir, 'progress.log');
  assert.deepEqual(progress.map(item => [item.key, item.phase]).at(-1), ['skill:gamma', 'done']);
  assert.ok(progress.some(item => item.phase === 'running'));
  const summary = setupMigrationStateStore(dir).readStrict().lastRun;
  assert.equal(summary?.sourceDeviceId, 'peer');
  assert.ok(summary?.applyReceipt);
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 2 });
  const back = await desktop.value<{ results: [string, string, string | null][] }>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(back.results, [['skill:alpha', 'done', null]]);
});

test('an old or unknown window never seals, and a preview-only plan cannot be handed off', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  relay(host, desktop, op => op.action === 'capabilities' ? { ok: true, value: {} } : undefined);
  assert.deepEqual(await host.call({ cmd: 'run', planId: 'plan-1', binding }), { ok: false, code: 'PRECONDITION_FAILED' });
  const unknown = await start(t, dir, 'host');
  relay(unknown, desktop);
  assert.deepEqual(await unknown.call({ cmd: 'run', planId: 'plan-1', binding }), { ok: false, code: 'ERR_ASSERTION' });
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding });
  const preview = await start(t, dir, 'host');
  relay(preview, desktop);
  assert.deepEqual(await preview.call({ cmd: 'run', planId: 'plan-2', binding }), { ok: false, code: 'SETUP_PLAN_EXPIRED' });
  assert.deepEqual(await desktop.call({ cmd: 'answer', op: { action: 'check', planId: 'plan-1', offer: 'x' } }),
    { ok: false, code: 'SETUP_PLAN_EXPIRED' });
  assert.equal(role(dir), null);
  assert.deepEqual(lines(dir, 'writes.log'), []);
});

test('a Skill key outside the handed snapshot cannot be skipped as already installed', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:unknown', binding });
  relay(host, desktop);
  assert.deepEqual(await host.call({ cmd: 'run', planId: 'plan-1', binding }), { ok: false, code: 'SETUP_PLAN_EXPIRED' });
  assert.deepEqual(lines(dir, 'writes.log'), []);
  assert.equal(setupMigrationStateStore(dir).readStrict().lastRun, null);
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 2 });
});

test('switching the original window after the handoff stops the host and returns the role without writing', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding });
  relay(host, desktop, async op => {
    if (op.action === 'check') await desktop.value({ cmd: 'switch-window' });
    return undefined;
  });
  assert.deepEqual(await host.call({ cmd: 'run', planId: 'plan-1', binding }), { ok: false, code: 'SETUP_PLAN_EXPIRED' });
  assert.deepEqual(lines(dir, 'writes.log'), []);
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 2 });
});

test('a hold during the host run keeps the role with the host and blocks both sides', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding });
  relay(host, desktop, async op => {
    if (op.action === 'check') await host.value({ cmd: 'hold' });
    return undefined;
  });
  assert.deepEqual(await host.call({ cmd: 'run', planId: 'plan-1', binding }), { ok: false, code: 'HOST_HOLD' });
  assert.deepEqual(lines(dir, 'writes.log'), []);
  assert.equal(role(dir).claimed, true);
  assert.deepEqual(await desktop.call({ cmd: 'apply', keys: ['skill:alpha'] }), { ok: false, code: 'PRECONDITION_FAILED' });
});

test('a host killed inside the import keeps the role while the desktop waits, then a restarted desktop previews and takes it back', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding });
  relay(host, desktop);
  await host.value({ cmd: 'die', at: 'in-import' });
  void host.call({ cmd: 'run', planId: 'plan-1', binding });
  const [code, signal] = await once(host.child, 'exit') as [number | null, NodeJS.Signals | null];
  assert.ok(signal === 'SIGKILL' || (process.platform === 'win32' && signal === null && code === 1), String([code, signal]));
  assert.equal(fs.readFileSync(path.join(dir, 'killed-at'), 'utf8'), 'in-import');
  assert.equal(role(dir).claimed, true);
  assert.deepEqual(lines(dir, 'writes.log'), []);
  const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-apply.json'), 'utf8'));
  assert.equal(ledger.current.settled, false);
  assert.deepEqual(await desktop.call({ cmd: 'apply', keys: ['skill:alpha'] }), { ok: false, code: 'PRECONDITION_FAILED' });
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, 'setup-migration-apply.json.lock'), past, past);
  assert.deepEqual(await desktop.call({ cmd: 'preview' }), { ok: false, code: 'PRECONDITION_FAILED' });
  assert.equal(role(dir).claimed, true);
  const restarted = await start(t, dir, 'desktop');
  assert.equal(typeof await restarted.value({ cmd: 'preview' }), 'string');
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 2 });
  const back = await restarted.value<{ results: unknown[] }>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(back.results, [['skill:alpha', 'done', null]]);
  assert.deepEqual(lines(dir, 'writes.log'), [{ role: 'desktop', entry: 'alpha' }]);
});

test('a lost finished reply returns the role, and the landed skill is never published twice', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding });
  relay(host, desktop, async op => {
    if (op.action !== 'finished') return undefined;
    await desktop.call({ cmd: 'answer', op });
    return { ok: false, code: 'RESULT_UNKNOWN' };
  });
  assert.deepEqual(await host.call({ cmd: 'run', planId: 'plan-1', binding }), { ok: false, code: 'RESULT_UNKNOWN' });
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 2 });
  await desktop.value({ cmd: 'confirm', planId: 'plan-3', key: 'skill:gamma', binding });
  const again = await start(t, dir, 'host');
  relay(again, desktop);
  assert.deepEqual(await again.call({ cmd: 'run', planId: 'plan-3', binding }), { ok: false, code: 'SETUP_PLAN_EXPIRED' });
  assert.deepEqual(lines(dir, 'writes.log'), [{ role: 'host', entry: 'gamma' }]);
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 4 });
});

test('a host held at the finished reply hands the role back only after the hold lifts, and nothing is redone', async t => {
  const dir = account(t);
  const desktop = await start(t, dir, 'desktop');
  const host = await start(t, dir, 'host');
  const bound = { ...binding, profile: dir };
  await desktop.value({ cmd: 'confirm', planId: 'plan-1', key: 'skill:gamma', binding: bound });
  relay(host, desktop, async op => {
    if (op.action !== 'finished') return undefined;
    const reply = await desktop.call({ cmd: 'answer', op });
    await host.value({ cmd: 'hold' });
    return reply;
  });
  assert.deepEqual(await host.call({ cmd: 'run', planId: 'plan-1', binding: bound }), { ok: false, code: 'HOST_HOLD' });
  assert.equal(role(dir).claimed, true);
  assert.deepEqual(await host.call({ cmd: 'retire' }), { ok: false, code: 'HOST_HOLD' });
  assert.deepEqual(await desktop.call({ cmd: 'apply', keys: ['skill:alpha'] }), { ok: false, code: 'PRECONDITION_FAILED' });
  const restarted = await start(t, dir, 'host');
  assert.deepEqual(await restarted.call({ cmd: 'retire' }), { ok: false, code: 'ERR_ASSERTION' });
  await host.value({ cmd: 'unhold' });
  await host.value({ cmd: 'retire' });
  assert.deepEqual(role(dir), { writer: 'desktop', epoch: 2 });
  assert.deepEqual(await host.call({ cmd: 'retire' }), { ok: false, code: 'PRECONDITION_FAILED' });
  const back = await desktop.value<{ results: [string, string, string | null][] }>({ cmd: 'apply', keys: ['skill:alpha'] });
  assert.deepEqual(back.results, [['skill:alpha', 'done', null]]);
  assert.deepEqual(lines(dir, 'writes.log'), [{ role: 'host', entry: 'gamma' }, { role: 'desktop', entry: 'alpha' }]);
});
