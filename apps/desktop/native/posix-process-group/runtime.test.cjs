const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { test } = require('node:test');

const addon = path.join(__dirname, 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-process-group.node');

function runChild(code, args = []) {
  return spawnSync(process.execPath, ['-e', code, addon, ...args], { encoding: 'utf8', timeout: 10_000 });
}

test('rejects invalid group IDs and refuses to kill an inherited group', () => {
  const child = runChild(`
    const assert = require('node:assert/strict');
    const group = require(process.argv[1]);
    for (const invalid of [undefined, null, '2', 0, 1, 2.5, NaN, Infinity, 2 ** 31, 2 ** 32 + 2]) {
      assert.throws(() => group.joinProcessGroup(invalid), /Invalid process group|must be a number/);
    }
    assert.throws(() => group.killOwnProcessGroup(), /Invalid process group/);
  `);
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('creates and joins a group, then terminates both members', { timeout: 10_000 }, async (t) => {
  function start(code, args = []) {
    const child = spawn(process.execPath, ['-e', code, addon, ...args], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    t.after(() => child.kill('SIGKILL'));
    const exited = once(child, 'exit');
    const ready = Promise.race([
      once(child, 'message').then(([pid]) => pid),
      exited.then(([code, signal]) => assert.fail(`Child exited before joining: ${code ?? signal}`)),
    ]);
    return { child, exited, ready };
  }

  const leader = start(`
    const group = require(process.argv[1]);
    process.once('message', () => group.killOwnProcessGroup());
    process.send(group.createProcessGroup());
  `);
  const pgid = await leader.ready;
  assert.equal(pgid, leader.child.pid);

  const member = start(`
    const assert = require('node:assert/strict');
    const group = require(process.argv[1]);
    assert.equal(group.createProcessGroup(), process.pid);
    process.on('disconnect', () => process.exit(0));
    process.send(group.joinProcessGroup(Number(process.argv[2])));
  `, [String(pgid)]);
  assert.equal(await member.ready, member.child.pid);
  leader.child.send('terminate');
  const exits = await Promise.all([leader.exited, member.exited]);
  assert.deepEqual(exits, [[null, 'SIGKILL'], [null, 'SIGKILL']]);
});
