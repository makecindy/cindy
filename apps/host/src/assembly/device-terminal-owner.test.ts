import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, realpath, rm, writeFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { IPty } from 'node-pty';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createDeviceTerminalOwner, type TerminalServices } from '../agent/m10/deviceTerminalOwnerCore.js';
import { createHostSshPool } from '../ssh/pool.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createRequestDocumentRegistry } from './request-document.js';
import { deviceTerminalFamily } from './device-terminal.js';

const peer = { status: 'ready', hostAdded: true, alias: 'cindy-studio', enrolledFingerprint: 'SHA256:' + 'A'.repeat(43) };
const office = {
  status: 'ready', hostAdded: true, alias: 'cindy-office', displayName: 'Office',
  endpoint: { user: 'fixture', port: 22, hostname: '192.0.2.10', hostKeys: ['ssh-ed25519 ' + 'A'.repeat(20)] },
};
const metadata = (targets: object, keyDeviceId = 'local') => JSON.stringify({ version: 1, keyDeviceId, targets });

async function fixture(t: TestContext, targets: object = { peer }) {
  const profileDir = await realpath(await mkdtemp(path.join(tmpdir(), 'terminal-owner-')));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const file = ownerScopedPath(profileDir, 'account', 'ssh-device-access.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, metadata(targets));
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
  function document(id: string) {
    const controller = new AbortController();
    const registration = { connection: Symbol(), document: id, signal: controller.signal, owner: { ...owner } };
    return { controller, registration };
  }
  const source = document('source'), target = document('target'), other = document('other');
  const stop = new Set<() => void>();
  const subscribe = (fn: () => void) => { stop.add(fn); return () => stop.delete(fn); };
  const calls: unknown[] = [];
  const warnings: unknown[][] = [];
  let permitted = true;
  const check = () => assert.ok(permitted);
  const admission = { profile: profileDir, assertCurrent: check };
  const services = {
    currentDeviceId: 'local', profileDir, admission, hostSsh: { pool },
    hostLog: { warn: (...args: unknown[]) => warnings.push(args) },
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
    const doc = [target, source, other].find(d => d.registration.document === (ctx as HostIpcHandlerContext).callerDocument)!;
    return { signal: doc.controller.signal, assertCurrent: () => doc.controller.signal.throwIfAborted(),
      streamId: 'stream', deliver: output => calls.push([doc.registration.document, output]) };
  });
  const bindings = deviceTerminalFamily.bind({ deviceTerminal } as Parameters<typeof deviceTerminalFamily.bind>[0]);
  async function run(doc: typeof source, op: string, ...args: unknown[]) {
    const finished: Array<() => void> = [];
    const ctx = { owner: { ...owner }, caller: 'local', callerDocument: doc.registration.document,
      signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {},
      onReplyFinished(fn: () => void) { finished.push(fn); } } as HostIpcHandlerContext;
    registry.bindAuthenticatedRequest(ctx, doc.registration);
    try { return await bindings['device-terminal:' + op](args, ctx); }
    finally { for (const fn of finished) fn(); }
  }
  t.after(() => source.controller.abort());
  const ticket = await run(source, 'open', { deviceId: 'peer', name: 'Studio' });
  assert.deepEqual(calls, []);
  const start = (doc = target) => run(doc, 'start', ticket, 7, 80, 24);
  return { source, target, other, calls, warnings, start, run, file, emit: (chunk: string) => emit(chunk),
    async replace(data: string) { await writeFile(file + '.new', data); await rename(file + '.new', file); },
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
  assert.deepEqual(f.calls, [['cindy-studio'], 'original', [90, 32], ['target', { generation: 7, instance: id, chunk: 'private' }]]);
  const next = await f.start();
  assert.notEqual(next, id);
  await f.run(f.target, 'write', 7, id, 'replayed');
  await f.run(f.target, 'write', 7, next, 'next');
  assert.deepEqual(f.calls.slice(4), ['kill', ['cindy-studio'], 'next']);
});

for (const reason of ['source', 'target', 'hold', 'rotate', 'loseLease'] as const) {
  test('device terminal refuses late writes and resizes after ' + reason, async t => {
    const f = await fixture(t);
    const id = await f.start();
    if (reason === 'source' || reason === 'target') f[reason].controller.abort();
    else await f[reason]();
    if (reason === 'source' || reason === 'target' || reason === 'hold') assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
    await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
    await assert.rejects(f.run(f.target, 'resize', 7, id, 110, 36));
    f.emit('late');
    assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
  });
}

for (const [change, before, after] of [
  ['identical replacement', { peer }, { peer }],
  ['addition', { peer }, { peer, office }],
  ['rename', { peer, office }, { peer, office: { ...office, displayName: 'Home' } }],
  ['address change', { peer, office }, { peer, office: { ...office, endpoint: { ...office.endpoint, hostname: '192.0.2.11' } } }],
  ['deletion', { peer, office }, { peer }],
] as const) {
  test('device terminal keeps the same PTY across unrelated record ' + change, async t => {
    const f = await fixture(t, before);
    const id = await f.start();
    await f.replace(metadata(after));
    await f.run(f.target, 'write', 7, id, 'input');
    await f.run(f.target, 'resize', 7, id, 90, 32);
    f.emit('output');
    assert.deepEqual(f.calls, [['cindy-studio'], 'input', [90, 32], ['target', { generation: 7, instance: id, chunk: 'output' }]]);
  });
}

test('device terminal rechecks consecutive replacements before start, output, resize and input', async t => {
  const f = await fixture(t);
  await f.replace(metadata({ peer, office }));
  const id = await f.start();
  await f.replace(metadata({ peer }));
  f.emit('first');
  await f.replace(metadata({ office, peer }));
  await f.run(f.target, 'resize', 7, id, 110, 36);
  await f.replace(metadata({ peer: { ...peer, status: 'revoked' } }));
  await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
  f.emit('late');
  assert.deepEqual(f.calls, [['cindy-studio'], ['target', { generation: 7, instance: id, chunk: 'first' }], [110, 36], 'kill']);
});

for (const [reason, contents] of [
  ['missing target', metadata({ office })],
  ['revoked', metadata({ peer: { ...peer, status: 'revoked' } })],
  ['disabled', metadata({ peer: { ...peer, status: 'off' } })],
  ['deleted', metadata({ peer: { ...peer, userDeleted: true } })],
  ['invalid deletion flag', metadata({ peer: { ...peer, userDeleted: 'true' } })],
  ['unregistered', metadata({ peer: { ...peer, hostAdded: false } })],
  ['outdated', metadata({ peer: { ...peer, needsUpdateVersion: '2' } })],
  ['invalid update marker', metadata({ peer: { ...peer, needsUpdateVersion: 2 } })],
  ['new alias', metadata({ peer: { ...peer, alias: 'cindy-new' } })],
  ['reassigned alias', metadata({ office: { ...office, alias: peer.alias }, peer })],
  ['ambiguous alias', metadata({ peer, office: { ...office, alias: peer.alias } })],
  ['different local device', metadata({ peer }, 'someone-else')],
  ['changed enrollment', metadata({ peer: { ...peer, enrolledFingerprint: 'SHA256:' + 'B'.repeat(43) } })],
  ['changed endpoint', metadata({ peer: { ...peer, endpoint: office.endpoint } })],
  ['missing file', null],
  ['corrupt file', '{'],
  ['unknown format', JSON.stringify({ version: 2, targets: { peer } })],
  ['oversized file', metadata({ peer }) + ' '.repeat(512 * 1024)],
] as const) {
  test('device terminal stops before delivering output after ' + reason, async t => {
    const f = await fixture(t);
    const id = await f.start();
    if (contents === null) await rm(f.file);
    else await f.replace(contents);
    f.emit('late');
    assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
    await f.replace(metadata({ peer }));
    await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
    await assert.rejects(f.run(f.target, 'resize', 7, id, 110, 36));
    assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
  });
}

test('device terminal denies resize if the replacement cannot be opened', async t => {
  const f = await fixture(t);
  const id = await f.start();
  await f.replace(metadata({ peer, office }));
  const open = fs.openSync;
  let attempted = false;
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] !== f.file) return open(...args);
    attempted = true;
    throw Object.assign(new Error('unreadable ' + f.file), { code: 'EACCES' });
  });
  await assert.rejects(f.run(f.target, 'resize', 7, id, 110, 36));
  assert.ok(attempted);
  assert.deepEqual(f.warnings, [['Device terminal access refresh failed', { reason: 'EACCES' }]]);
  f.emit('late');
  assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
});

test('device terminal logs controlled refresh failures once per reason across sessions', async t => {
  const f = await fixture(t);
  await f.start();
  await f.replace('{"private field":');
  f.emit('late');
  assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
  const open = () => f.run(f.source, 'open', { deviceId: 'peer', name: 'Studio' });
  await assert.rejects(open(), { code: 'PERMISSION_DENIED', message: '[PERMISSION_DENIED] Device terminal unavailable' });
  await rm(f.file);
  await assert.rejects(open(), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(f.warnings, [
    ['Device terminal access refresh failed', { reason: 'INVALID_JSON' }],
    ['Device terminal access refresh failed', { reason: 'ENOENT' }],
  ]);
});

for (const revoked of [false, true]) {
  test('device terminal checks the latest replacement before accepting a read, revoked=' + revoked, async t => {
    const f = await fixture(t);
    const id = await f.start();
    await f.replace(metadata({ peer, office }));
    const next = f.file + '.next';
    await writeFile(next, metadata({ peer: revoked ? { ...peer, status: 'revoked' } : peer }));
    const open = fs.openSync;
    const close = fs.closeSync;
    let reads = 0;
    let first: number | undefined;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
      const fd = open(...args);
      if (args[0] === f.file && ++reads === 1) first = fd;
      return fd;
    });
    t.mock.method(fs, 'closeSync', (fd: number) => {
      close(fd);
      if (fd !== first) return;
      first = undefined;
      fs.renameSync(next, f.file);
    });
    f.emit('output');
    if (revoked) {
      assert.deepEqual(f.calls, [['cindy-studio'], 'kill']);
      await assert.rejects(f.run(f.target, 'write', 7, id, 'late'));
    } else {
      await f.run(f.target, 'write', 7, id, 'input');
      assert.deepEqual(f.calls, [['cindy-studio'], ['target', { generation: 7, instance: id, chunk: 'output' }], 'input']);
    }
    assert.equal(reads, 2);
  });
}
