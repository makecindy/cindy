import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SearchEvent } from '@cindy/file-browser-core';
import { assembleProjectSearch } from './assembly/project-search.ts';

const owner = { dataOwnerId: 'fixture', ownerGeneration: 3 };
const logger = { debug() {}, info() {}, warn() {}, error() {} };
type Row = { workingDir: string; remoteHostId?: string; agentDeviceId?: string };
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'search-test-'));
  const root = path.join(dir, 'project');
  await mkdir(root);
  let actor = { ...owner };
  let binary = process.execPath;
  let spawns = 0;
  let row: (id: string) => Promise<Row | null> = async id => id === 'session' ? { workingDir: root } : null;
  let held = false;
  const holds = new EventEmitter();
  const api = assembleProjectSearch({
    currentOwner: () => actor,
    held: () => held,
    onHold: listener => { holds.on('hold', listener); },
    session: id => row(id),
    localDevice: id => id === 'this-device',
    binary: () => { spawns++; return binary; },
    logger,
  });
  const batches: SearchEvent[][] = [];
  const events = new EventEmitter();
  const disconnect = api.connect('stream', owner, batch => {
    batches.push(batch.events);
    events.emit('batch', batch.events);
    return true;
  });
  assert.ok(disconnect);
  t.after(async () => { api.reset(); await rm(dir, { recursive: true, force: true }); });
  const request = { streamId: 'stream', windowId: 'window', owner, generation: 1, sessionId: 'session',
    workdir: root, searchId: 'search', query: 'fixture', maxMatches: 1000, caseSensitive: true };
  return { dir, root, api, batches, request, events, disconnect, spawns: () => spawns,
    setHeld(value: boolean) { held = value; if (held) holds.emit('hold'); },
    setBinary(value: string) { binary = value; }, setRow(value: typeof row) { row = value; },
    setOwner(value: typeof owner) { actor = value; } };
}
test('Host requires a connected owner and the session project root before spawning', async t => {
  const f = await fixture(t);
  let generation = 0;
  async function denied(args: Record<string, unknown>, expected: string) {
    const reply = await f.api.invoke('start', { ...f.request, ...args, generation: ++generation });
    assert.deepEqual('code' in reply && reply.code, expected);
    assert.equal(f.spawns(), 0);
  }
  await denied({ owner: { ...owner, dataOwnerId: 'other' } }, 'SEARCH_SCOPE_CHANGED');
  await denied({ owner: { ...owner, ownerGeneration: 2 } }, 'SEARCH_SCOPE_CHANGED');
  await denied({ streamId: 'unknown' }, 'SEARCH_SCOPE_CHANGED');
  await denied({ sessionId: 'missing' }, 'PERMISSION_DENIED');
  await denied({ workdir: f.dir }, 'PERMISSION_DENIED');
  await denied({ workdir: f.root + '/../project' }, 'INVALID_PARAMS');
  if (path.sep !== '/') await denied({ workdir: [f.root, '..', 'project'].join(path.sep) }, 'INVALID_PARAMS');
  await denied({ workdir: '.' }, 'INVALID_PARAMS');
  await denied({ maxMatches: 1001 }, 'INVALID_PARAMS');
  await denied({ remoteHostId: 'ssh-fixture' }, 'UNSUPPORTED_CAPABILITY');
  f.setRow(async () => ({ workingDir: f.root, remoteHostId: 'remote' }));
  await denied({}, 'UNSUPPORTED_CAPABILITY');
  f.setRow(async () => ({ workingDir: f.root, agentDeviceId: 'other-device' }));
  await denied({}, 'UNSUPPORTED_CAPABILITY');
  f.setOwner({ ...owner, dataOwnerId: 'next' });
  await denied({}, 'SEARCH_SCOPE_CHANGED');
});
test('cancel while resolving a project fences pending starts and delayed older requests', async t => {
  const f = await fixture(t);
  let release!: (row: Row) => void;
  f.setRow(() => new Promise(resolve => { release = resolve; }));
  const pending = f.api.invoke('start', f.request);
  assert.deepEqual(await f.api.invoke('cancel', { ...f.request, generation: 2 }), { ok: true });
  release({ workingDir: f.root });
  assert.equal((await pending as { code: string }).code, 'SEARCH_SUPERSEDED');
  f.setRow(async () => null);
  assert.equal((await f.api.invoke('start', f.request) as { code: string }).code, 'SEARCH_SUPERSEDED');
  assert.equal(f.spawns(), 0);
});
const rg = process.env.CINDY_TEST_RG_PATH;
test('real rg returns only project matches, batches by 32, and emits one capped terminal', { skip: !rg, timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.setBinary(rg!);
  await writeFile(path.join(f.root, 'in.txt'), 'fixture\n'.repeat(80));
  await writeFile(path.join(f.dir, 'outside.txt'), 'fixture-secret\n');
  const terminal = new Promise<void>(resolve => f.events.on('batch', (batch: SearchEvent[]) => {
    if (batch.some(e => e.type !== 'match')) resolve();
  }));
  const other: unknown[] = [];
  f.api.connect('other', owner, batch => { other.push(batch); return true; });
  assert.equal((await f.api.invoke('start', { ...f.request, maxMatches: 65 })).ok, true);
  await terminal;
  const all = f.batches.flat();
  assert.equal(f.spawns(), 1);
  assert.deepEqual(other, []);
  assert.equal(all.length, 66);
  assert.ok(f.batches.every(b => b.length <= 32));
  assert.ok(all.slice(0,-1).every(e => e.type === 'match' && e.relPath === 'in.txt' && e.searchId === 'search'));
  assert.deepEqual(all.at(-1), { type: 'end', searchId: 'search', truncated: true, totalMatches: 65, totalFiles: 1 });
});
test('real rg skips an external file symlink during a project search', { skip: !rg || process.platform === 'win32', timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.setBinary(rg!);
  await writeFile(path.join(f.dir, 'external.txt'), 'fixture');
  await symlink(path.join(f.dir, 'external.txt'), path.join(f.root, 'link.txt'));
  const terminal = new Promise<void>(resolve => f.events.on('batch', (batch: SearchEvent[]) => {
    if (batch.some(e => e.type !== 'match')) resolve();
  }));
  await f.api.invoke('start', f.request);
  await terminal;
  assert.deepEqual(f.batches.flat(), [{ type: 'end', searchId: 'search', truncated: false, totalMatches: 0, totalFiles: 0 }]);
});
async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, 'deadline waiting for the owned search child');
    // real-wait: wait for the OS to reap the fixture PID after SIGKILL.
    await delay(15);
  }
}
for (const action of ['cancel', 'replace', 'disconnect', 'reset']) {
  test('Host reaps a child that ignores SIGTERM on ' + action, { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const exe = path.join(f.dir, 'rg-fixture');
    const pidFile = path.join(f.root, 'pid');
    await writeFile(exe, '#!' + process.execPath + '\nprocess.on("SIGTERM",()=>{});require("node:fs").writeFileSync("pid",String(process.pid));setInterval(()=>{},1000);', { mode: 0o700 });
    f.setBinary(exe);
    assert.equal((await f.api.invoke('start', f.request)).ok, true);
    let pid = 0;
    await until(async () => {
      try { pid = Number(await readFile(pidFile, 'utf8')); return pid > 0; } catch { return false; }
    });
    let exited = false;
    t.after(() => { if (!exited) try { process.kill(pid, 'SIGKILL'); } catch {} });
    if (action === 'cancel') await f.api.invoke('cancel', { ...f.request, generation: 2 });
    if (action === 'replace') {
      f.setRow(async () => null);
      await f.api.invoke('start', { ...f.request, generation: 2, searchId: 'next' });
    }
    if (action === 'disconnect') f.disconnect();
    if (action === 'reset') f.api.reset();
    await until(async () => {
      try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
    });
    exited = true;
    assert.deepEqual(f.batches, []);
  });
}

test('profile hold terminates the accepted search before its first batch and permits a fresh start', { skip: !rg, timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.setBinary(rg!);
  await writeFile(path.join(f.root, 'file.txt'), 'fixture');
  assert.equal((await f.api.invoke('start', f.request)).ok, true);
  assert.equal(f.batches.length, 0);
  f.setHeld(true);
  const old = { type: 'error', searchId: 'search', message: 'Project search stopped because the profile is in use' };
  assert.deepEqual(f.batches.flat(), [old]);
  assert.equal((await f.api.invoke('start', { ...f.request, generation: 2 })).ok, false);
  f.setHeld(false);
  const done = new Promise<void>(resolve => f.events.on('batch', (batch: SearchEvent[]) => {
    if (batch.some(ev => ev.searchId === 'new' && ev.type === 'end')) resolve();
  }));
  assert.equal((await f.api.invoke('start', { ...f.request, generation: 3, searchId: 'new' })).ok, true);
  await done;
  const all = f.batches.flat();
  assert.deepEqual(all.filter(ev => ev.searchId === 'search'), [old]);
  assert.deepEqual(all.filter(ev => ev.searchId === 'new').map(ev => ev.type), ['match', 'end']);
});

test('project search enforces the exact UTF-8 JSON batch limit including the envelope', { skip: !rg, timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.setBinary(rg!);
  const file = path.join(f.root, 'f.txt');
  async function search(line: string, generation: number) {
    f.batches.length = 0;
    await writeFile(file, line);
    const done = new Promise<void>(resolve => {
      const receive = (batch: SearchEvent[]) => {
        if (batch.some(ev => ev.type !== 'match')) { f.events.off('batch', receive); resolve(); }
      };
      f.events.on('batch', receive);
    });
    assert.equal((await f.api.invoke('start', { ...f.request, generation })).ok, true);
    await done;
    return f.batches.flat();
  }
  const text = 'fixture汉';
  const [match] = await search(text, 1);
  assert.equal(match.type, 'match');
  const bytes = (events: SearchEvent[]) => Buffer.byteLength(JSON.stringify({ searchId: f.request.searchId, events }));
  const limit = 512 * 1024;
  const exact = text + 'x'.repeat(limit - bytes([match]));
  assert.equal((await search(exact, 2))[0].type, 'match');
  assert.equal(bytes(f.batches[0]), limit);
  assert.ok(f.batches.every(batch => bytes(batch) <= limit));
  assert.deepEqual((await search(exact + 'x', 3)).map(ev => ev.type), ['error']);
});
