import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { withRetiredGroupExecutor } from './group-handoff-executor.js';
import { once } from 'node:events';

test('two enrolled executors contend for a canonical room, respect retirement and fence delayed dispatch', { timeout: 60000 }, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'group-contenders-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function start() {
    const child = fork(fileURLToPath(new URL('../test-support/group-handoff-contender.ts', import.meta.url)), [], {
      execArgv: ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, 'exit'); child.kill(); await stopped;
      }
    });
    return child;
  }
  const first = start(), second = start();
  const scope = { ownerRoot: root, ownerId: 'account', endpoint: 'http://127.0.0.1',
    actorId: 'actor', deviceId: 'desk', roomId: 'canonical-room' };
  async function request(child: typeof first, message: unknown) {
    const result = once(child, 'message');
    child.send(message as Parameters<typeof child.send>[0]);
    return (await result)[0];
  }
  assert.equal(await request(first, { scope, retired: false }), 'closed');
  assert.equal(await request(first, { scope, retired: true }), 'entered');
  assert.equal(await request(second, { scope, retired: true }), 'busy');
  assert.equal(await request(second, { scope: { ...scope, deviceId: 'other-device' }, retired: true }), 'entered');
  second.send('invalidate');
  assert.equal(await request(second, 'release'), 'revoked');
  const messages: unknown[] = [];
  first.on('message', message => messages.push(message));
  const finished = new Promise<void>(resolve => first.on('message', m => { if (m === 'completed') resolve(); }));
  first.send('release');
  await finished;
  assert.deepEqual(messages, ['dispatched', 'completed']);
  assert.equal(await request(second, { scope, retired: true }), 'entered');
  second.send('invalidate');
  assert.equal(await request(second, 'release'), 'revoked');
});

for (const outcome of ['return', 'throw']) {
  test(`a delayed callback cannot write during the next lock tenure after ${outcome}`, async t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'group-tenure-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const scope = { ownerRoot: root, ownerId: 'owner', endpoint: 'http://127.0.0.1',
      actorId: 'actor', deviceId: 'device', roomId: 'room' };
    const retirement = () => () => {};
    let delayed!: () => void;
    const first = withRetiredGroupExecutor(scope, retirement, async check => {
      delayed = () => { check(); writeFileSync(path.join(root, 'late'), 'first'); };
      if (outcome === 'throw') throw new Error('worker stopped');
    });
    if (outcome === 'throw') await assert.rejects(first, /worker stopped/);
    else assert.equal((await first).status, 'completed');
    const second = await withRetiredGroupExecutor(scope, retirement, async check => {
      assert.throws(delayed, /room lock/i);
      check();
      writeFileSync(path.join(root, 'current'), 'second');
    });
    assert.equal(second.status, 'completed');
    assert.equal(existsSync(path.join(root, 'current')), true);
    assert.equal(existsSync(path.join(root, 'late')), false);
  });
}
