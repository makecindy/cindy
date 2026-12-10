import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, watch } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupFailedRun, holdOriginal } from './host-package-windows-observer.ts';
import test from 'node:test';
import { verifyExitTree, verifyStopReceipt, verifyStoppedStatus, verifySessionReadback } from './host-package-process-tree.ts';
import type { ProcessBirth, ProcessRecord, SealedTrace } from './host-package-process-tree.ts';

const wrapper = { pid: 11, birth: '101' };
const host = { pid: 12, birth: '102' };
const terminal = { pid: 13, birth: '103' };
const shell = { pid: 14, birth: '104' };
const late = { pid: 15, birth: '150' };
const survivor = { pid: 16, birth: '151' };
const unrelated = { pid: 20, birth: '99' };
const start = (process: ProcessBirth, parent: number) => ({ ...process, parent });
const exit = (process: ProcessBirth, time: number) => ({ ...process, exit: String(time) });
const records: ProcessRecord[] = [
  start(wrapper, 8), start(host, wrapper.pid), start(terminal, host.pid), start(shell, terminal.pid),
  exit(shell, 160), exit(terminal, 180), exit(host, 190), exit(wrapper, 199),
];
const pairs: [ProcessBirth,ProcessBirth][] = [[host,wrapper],[terminal,host],[shell,terminal]];
const check = (changes: Partial<SealedTrace> = {}) => verifyExitTree({
  eof: true, lost: [0,0,0], records: structuredClone(records), live: [unrelated], ...changes,
}, wrapper, [host,terminal,shell], unrelated, pairs);

test('lifecycle worker returns only valid challenges with a JSON response', { timeout: 10000 }, async context => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lifecycle-worker-'));
  const signal = AbortSignal.timeout(5000);
  const nonce = randomUUID();
  const challenge = randomUUID();
  const receiptName = 'unrelated.json';
  const ready = (async () => {
    for await (const event of watch(dir, { signal })) {
      if (event.eventType === 'rename' && event.filename === receiptName) {
        return JSON.parse(await readFile(path.join(dir, receiptName), 'utf8'));
      }
    }
    throw new Error('Lifecycle worker receipt was not published');
  })();
  const workerFile = fileURLToPath(new URL('./host-package-lifecycle-worker.ts', import.meta.url));
  const child = spawn(process.execPath, ['--experimental-strip-types', workerFile, 'unrelated', dir, nonce], { stdio: 'ignore' });
  const closed = once(child, 'close');
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try { await closed; } finally { await rm(dir, { recursive: true, force: true }); }
  });
  const { pid, port, role } = await Promise.race([ready, closed.then(() => { throw new Error('Lifecycle worker exited before readiness'); })]);
  const request = (route: string, query: URLSearchParams) => fetch('http://127.0.0.1:' + port + route + '?' + query,
    { headers: { connection: 'close' }, signal });
  const invalid = await request('/exit', new URLSearchParams({ nonce, challenge: 'not-a-uuid' }));
  assert.equal(invalid.status, 400);
  assert.equal(await invalid.text(), '');
  const response = await request('/exit', new URLSearchParams({ nonce, challenge }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), { pid, role, nonce, challenge });
  assert.deepEqual(await closed, [0, null]);
});

test('managed stop requires the stopping receipt and a determinate stopped status', () => {
  verifyStopReceipt('Cindy Host is stopping.\r\n');
  verifyStoppedStatus({ running: false, authenticated: true });
  for (const text of ['', 'Cindy Host is not running.', 'Cindy Host is stopping.\nCindy Host is not running.']) {
    assert.throws(() => verifyStopReceipt(text));
  }
  for (const running of [true, null, undefined]) assert.throws(() => verifyStoppedStatus({ running }));
});

test('handle exit is provisional until EOF includes a late short-lived parent and its last child', () => {
  assert.throws(() => check({ eof: false }), /fully consumed/);
  const deliveredLast = [start(survivor,late.pid), exit(late,159), start(late,shell.pid)];
  assert.throws(() => check({ records: [...records,...deliveredLast], live: [unrelated,survivor] }), /No exit/);
  const members = check({ records: [...records,exit(survivor,175),...deliveredLast] });
  assert.equal(members.length, 6);
  for (const lost of [[1,0,0],[0,1,0],[0,0,1]]) assert.throws(() => check({ lost }), /lost/);
});

test('original handles and process lifetimes distinguish a reused PID or an unrelated process', () => {
  assert.equal(check().length, 4);
  assert.throws(() => check({ live: [unrelated,shell] }), /contradicts/);
  assert.throws(() => check({ live: [unrelated,{ pid: shell.pid, birth: 'unknown' }] }), /Unverified/);
  assert.throws(() => check({ live: [] }), /Unrelated/);
  for (const p of [host,shell]) assert.throws(() => check({ records: records.filter(r => !(r.pid === p.pid && r.exit)) }), /No exit/);
  assert.throws(() => check({ records: [...records,start({pid: host.pid,birth: '103'},8)] }), /Ambiguous parent/);
  const newHost = { ...host, birth: '201' };
  const another = { pid: 30, birth: '202' };
  assert.equal(check({ records: [...records,start(newHost,8),start(another,newHost.pid)], live: [unrelated,newHost,another] }).length, 4);
  assert.throws(() => check({ records: records.map(r => r.parent === terminal.pid ? { ...r, parent: unrelated.pid } : r) }), /outside/);
  assert.throws(() => check({ records: [...records,exit(survivor,175)] }), /unmatched/);
});

test('restart reads the original owner, server id and title even if another session has the same title', () => {
  const owner = { dataOwnerId: 'synthetic', ownerGeneration: 3 };
  const session = { id: 'original-id', title: 'original-title' };
  const read = (result: Parameters<typeof verifySessionReadback>[0]) =>
    verifySessionReadback(result, owner, session.id, session.title);
  read({ owner, session });
  assert.throws(() => read({ owner, session: { ...session, id: 'new-id' } }), /replaced/);
  assert.throws(() => read({ owner, session: { ...session, title: 'new-title' } }), /title/);
  assert.throws(() => read({ owner: { ...owner, dataOwnerId: 'other' }, session }), /owner/);
});

const owner = { dataOwnerId: 'synthetic', ownerGeneration: 1 };
for (const [stage, action] of Object.entries({
  stop: () => verifyStopReceipt('Cindy Host is not running.'),
  readback: () => verifySessionReadback({ owner, session: { id: 'replacement', title: 'seed' } }, owner, 'original', 'seed'),
})) {
  test('failed ' + stage + ' preserves the original failure and cleans the owned process', { timeout: 20000 }, async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(child, 'exit');
    await once(child, 'spawn');
    const records: (string[] | undefined)[] = [];
    try {
      const originalHandle = process.platform === 'win32' ? await holdOriginal(child.pid!, process.env, true) : undefined;
      assert.ok(child.exitCode === null && child.signalCode === null);
      let original: unknown;
      await assert.rejects(async () => {
        try { action(); } catch (e) {
          original = e;
          await cleanupFailedRun(e, [{ async cleanup() {
            assert.deepEqual(records, [undefined]);
            if (originalHandle) await originalHandle.cleanup(); else child.kill();
            await exited;
          } }], async result => { records.push(result); });
        }
      }, e => e === original);
      assert.deepEqual(records, [undefined, ['fulfilled']]);
      assert.ok(child.signalCode !== null || child.exitCode !== null);
    } finally { child.stdin.end(); await exited; }
  });
}
