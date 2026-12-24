import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { IPty } from 'node-pty';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { tmuxSessionName } from '../../../desktop/src/main/device-terminal-window/sshCommand.js';
import { createDeviceTerminalOwner, type TerminalServices } from '../agent/m10/deviceTerminalOwnerCore.js';
import { createHostSshPool } from '../ssh/pool.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createRequestDocumentRegistry } from './request-document.js';
import { deviceTerminalFamily } from './device-terminal.js';

const SSH = ['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-studio'];

async function fixture(t: TestContext, options: { recoveryGraceMs?: number } = {}) {
  const profileDir = await realpath(await mkdtemp(path.join(tmpdir(), 'terminal-owner-')));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const file = ownerScopedPath(profileDir, 'account', 'ssh-device-access.json');
  await mkdir(path.dirname(file), { recursive: true });
  const metadata = (alias = 'cindy-studio') => JSON.stringify({ version: 1, targets: { peer: { status: 'ready', hostAdded: true, alias } } });
  await writeFile(file, metadata());
  const user = path.join(profileDir, 'config');
  await writeFile(user, 'Host cindy-studio\n  HostName fixture.invalid\n  User fixture\n');
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const db = { userId: 'account' };
  let hold = 0;
  const pool = createHostSshPool({
    profileDir, configFiles: { user, managed: path.join(profileDir, 'managed') },
    db: () => db, owner: () => owner, profileHold: () => null, holdGeneration: () => hold, isOwnerBoundaryPending: () => false,
    requestWindow: async () => assert.fail('unexpected SSH connection'),
    logger: { debug() {}, error() {}, info() {}, warn() {} },
  });
  t.after(() => pool.close());
  const registry = createRequestDocumentRegistry();
  function document(id: string, stamp: typeof owner = owner) {
    const controller = new AbortController();
    const registration = { connection: Symbol(), document: id, signal: controller.signal, owner: { ...stamp } };
    return { controller, registration };
  }
  const source = document('source'), target = document('target'), nextTarget = document('next-target'), other = document('other'),
    foreign = document('foreign', { dataOwnerId: 'other-account', ownerGeneration: 1, canEnterApp: true });
  const stop = new Set<() => void>();
  const subscribe = (fn: () => void) => { stop.add(fn); return () => stop.delete(fn); };
  const calls: unknown[] = [];
  let permitted = true;
  const check = () => assert.ok(permitted);
  const admission = { profile: profileDir, assertCurrent: check };
  const services = {
    currentDeviceId: 'local', profileDir, admission, hostSsh: { pool },
    captureDocument: (ctx: HostIpcHandlerContext) => registry.capture(ctx, () => owner, admission),
    targetedConfirmations: { assertEndorsed: (doc: object) => assert.equal(doc, source.registration) },
    taskWriteAdmission: { readOwnerStamp: () => owner, profileHoldGeneration: () => hold,
      assertWritable: check, isOwnerBoundaryPending: () => false },
    ownerBoundary: { onStop: subscribe }, profileHolds: { subscribe },
    captureDeviceAuthority: () => ({ check, assertDeliveryCurrent: check }),
  } as unknown as TerminalServices;
  let emit = (_chunk: string) => {};
  const deviceTerminal = createDeviceTerminalOwner(services, (_command, args) => {
    calls.push(args);
    return {
      pid: 20, cols: 80, rows: 24, process: 'synthetic', handleFlowControl: false,
      pause() {}, resume() {}, clear() {},
      write(data: string | Buffer) { calls.push(data); }, resize(x: number, y: number) { calls.push([x, y]); },
      kill() { calls.push('kill'); },
      onData(cb: typeof emit) { emit = cb; return { dispose() {} }; },
      onExit() { return { dispose() {} }; },
    } satisfies IPty;
  }, ctx => {
    const doc = [target, nextTarget, source, other, foreign].find(d => d.registration.document === (ctx as HostIpcHandlerContext).callerDocument)!;
    return { signal: doc.controller.signal, assertCurrent: () => doc.controller.signal.throwIfAborted(),
      streamId: 'stream', deliver: output => calls.push([doc.registration.document, output]) };
  }, options);
  const bindings = deviceTerminalFamily.bind({ deviceTerminal } as Parameters<typeof deviceTerminalFamily.bind>[0]);
  async function run(doc: typeof source, op: string, ...args: unknown[]) {
    const previousOwnerId = owner.dataOwnerId;
    if (doc.registration.owner.dataOwnerId !== previousOwnerId) owner.dataOwnerId = doc.registration.owner.dataOwnerId;
    const finished: Array<() => void> = [];
    const ctx = { owner: { ...owner }, caller: 'local', callerDocument: doc.registration.document,
      signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {},
      onReplyFinished(fn: () => void) { finished.push(fn); } } as HostIpcHandlerContext;
    registry.bindAuthenticatedRequest(ctx, doc.registration);
    try { return await bindings['device-terminal:' + op](args, ctx); }
    finally { for (const fn of finished) fn(); owner.dataOwnerId = previousOwnerId; }
  }
  t.after(() => source.controller.abort());
  const ticket = await run(source, 'open', { deviceId: 'peer', name: 'Studio' });
  assert.deepEqual(calls, []);
  const start = (doc = target, epoch = 7, tmuxRetain?: boolean) =>
    run(doc, 'start', ticket, epoch, 80, 24, ...(tmuxRetain === undefined ? [] : [tmuxRetain]));
  return { source, target, nextTarget, other, foreign, ticket, calls, start, run, emit: (chunk: string) => emit(chunk),
    async replace(alias?: string) { await writeFile(file + '.new', metadata(alias)); await rename(file + '.new', file); },
    rotate() { owner.ownerGeneration++; }, loseLease() { permitted = false; },
    hold() { hold++; for (const fn of stop) fn(); } };
}

test('registered terminal routes pin both documents, epoch and PTY instance across request completion', async t => {
  const f = await fixture(t);
  await assert.rejects(f.start(f.source));
  const id = await f.start();
  await assert.rejects(f.start(f.other));
  await assert.rejects(f.run(f.other, 'write', 7, id, 'foreign'));
  await f.run(f.target, 'resize', 6, id, 80, 30);
  await f.run(f.target, 'write', 7, 'retired', 'old');
  await f.run(f.target, 'write', 7, id, 'original');
  await f.run(f.target, 'resize', 7, id, 90, 32);
  f.emit('private');
  assert.deepEqual(f.calls, [SSH, 'original', [90, 32], ['target', { generation: 7, instance: id, chunk: 'private' }]]);
  const next = await f.start();
  assert.notEqual(next, id);
  await f.run(f.target, 'write', 7, id, 'replayed');
  await f.run(f.target, 'write', 7, next, 'next');
  assert.deepEqual(f.calls.slice(4), ['kill', SSH, 'next']);
});

for (const reason of ['source', 'hold', 'rotate', 'loseLease', 'replace'] as const) {
  test('device terminal refuses late writes and resizes after ' + reason, async t => {
    const f = await fixture(t);
    const id = await f.start();
    if (reason === 'source') f[reason].controller.abort();
    else await f[reason]();
    if (reason === 'source' || reason === 'hold') assert.deepEqual(f.calls, [SSH, 'kill']);
    await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
    await assert.rejects(f.run(f.target, 'resize', 7, id, 110, 36));
    f.emit('late');
    assert.deepEqual(f.calls, [SSH, 'kill']);
  });
}

test('device terminal detaches on terminal document retirement and drops input', async t => {
  const f = await fixture(t);
  const id = await f.start();
  f.target.controller.abort();
  assert.deepEqual(f.calls, [SSH]);
  await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
  await assert.rejects(f.run(f.target, 'resize', 7, id, 110, 36));
  f.emit('late');
  assert.deepEqual(f.calls, [SSH]);
});

test('device terminal rebinds a refreshed document within grace and replays buffered output', async t => {
  const f = await fixture(t);
  const id = await f.start();
  f.emit('before');
  f.target.controller.abort();
  f.emit('buffered');
  const again = await f.start(f.nextTarget);
  assert.equal(again, id);
  assert.deepEqual(f.calls, [SSH, ['target', { generation: 7, instance: id, chunk: 'before' }],
    ['next-target', { generation: 7, instance: id, chunk: 'beforebuffered' }]]);
  await assert.rejects(f.run(f.target, 'write', 7, id, 'old'));
  await f.run(f.nextTarget, 'write', 7, id, 'fresh');
  f.emit('after');
  assert.deepEqual(f.calls.slice(3), ['fresh', ['next-target', { generation: 7, instance: id, chunk: 'after' }]]);
});

test('device terminal ends a detached session after the grace window expires', async t => {
  const f = await fixture(t, { recoveryGraceMs: 20 });
  await f.start();
  f.target.controller.abort();
  // real-wait: grace timer is a real 20ms timer; wait past expiry to observe retire
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(f.calls, [SSH, 'kill']);
  await assert.rejects(f.start(f.nextTarget));
  assert.deepEqual(f.calls, [SSH, 'kill']);
});

test('device terminal ends a detached session on epoch change or account boundary', async t => {
  const epoch = await fixture(t);
  await epoch.start();
  epoch.target.controller.abort();
  await assert.rejects(epoch.start(epoch.nextTarget, 8));
  assert.deepEqual(epoch.calls, [SSH, 'kill']);
  const account = await fixture(t);
  await account.start();
  account.target.controller.abort();
  account.hold();
  assert.deepEqual(account.calls, [SSH, 'kill']);
  await assert.rejects(account.start(account.nextTarget));
});

test('device terminal forwards tmux retention to the Host ssh command', async t => {
  const f = await fixture(t);
  await f.start(f.target, 7, true);
  const args = f.calls[0] as string[];
  assert.deepEqual(args.slice(0, 6), [...SSH.slice(0, 4), '-tt', 'cindy-studio']);
  assert.equal(args.length, 7);
  assert.match(args[6]!, new RegExp('exec tmux new-session -A -s ' + tmuxSessionName('peer', 'account') + '$'));
});

test('device terminal stop retires a detached session immediately and blocks reattach', async t => {
  const f = await fixture(t);
  const id = await f.start();
  f.target.controller.abort();
  assert.deepEqual(f.calls, [SSH]);
  await f.run(f.source, 'stop', f.ticket, 7);
  assert.deepEqual(f.calls, [SSH, 'kill']);
  f.emit('late');
  await assert.rejects(f.start(f.nextTarget));
  await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
  assert.deepEqual(f.calls, [SSH, 'kill']);
});

test('device terminal stop rejects unknown tickets, foreign accounts and mismatched generations', async t => {
  const f = await fixture(t);
  await assert.rejects(f.run(f.source, 'stop', 'unknown', 7));
  await f.start();
  await assert.rejects(f.run(f.source, 'stop', f.ticket, 8));
  await assert.rejects(f.run(f.foreign, 'stop', f.ticket, 7));
  assert.deepEqual(f.calls, [SSH]);
  await f.run(f.source, 'stop', f.ticket, 7);
  assert.deepEqual(f.calls, [SSH, 'kill']);
});

test('device terminal stop retires an unstarted ticket', async t => {
  const f = await fixture(t);
  await f.run(f.source, 'stop', f.ticket, 1);
  await assert.rejects(f.start());
  assert.deepEqual(f.calls, []);
});

test('device terminal reports an alias-changed exit and kills the PTY when the target record changes', async t => {
  const f = await fixture(t);
  const id = await f.start();
  await f.replace('cindy-renamed');
  f.emit('after');
  assert.deepEqual(f.calls, [SSH,
    ['target', { generation: 7, instance: id, exit: { code: null, signal: 'alias-changed' } }], 'kill']);
  await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
});
