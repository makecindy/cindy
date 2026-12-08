import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const runner = new URL('../../packages/maker-core/src/agents/codex/spawn-owned-codex.ts', import.meta.url);
const posixGuard = process.platform === 'darwin' || process.platform === 'linux';

const fakeCodex = `
  import { spawn } from 'node:child_process';
  const tool = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  process.on('SIGTERM', () => {});
  if (process.argv[1] === 'pipe') {
    process.stdin.on('data', () => console.log('pong'));
    process.stdin.on('end', () => tool.kill('SIGKILL'));
  }
  tool.on('exit', () => process.exit(0));
  console.log(JSON.stringify({ codex: process.pid, tool: tool.pid }));
`;

function startOwner(cwd, stdin) {
  const owner = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { getCodexOwnerGuard, spawnOwnedCodex } from ${JSON.stringify(runner.href)};
    const child = spawnOwnedCodex(process.execPath, [
      '--input-type=module', '-e', ${JSON.stringify(fakeCodex)}, ${JSON.stringify(stdin)}
    ], { stdio: [${JSON.stringify(stdin)}, 'pipe', 'pipe'] });
    const onGuardReady = () => {
      const guardPid = getCodexOwnerGuard(child)?.pid;
      if (guardPid === undefined) return;
      child.stdio[3].off('data', onGuardReady);
      console.log(guardPid);
      child.stdout.pipe(process.stdout, { end: false });
    };
    child.stdio[3].on('data', onGuardReady);
    child.stderr.pipe(process.stderr, { end: false });
    if (child.stdin) process.stdin.pipe(child.stdin);
    child.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
      process.stdin.destroy();
    });
  `], {
    cwd,
    env: { PATH: '/usr/bin:/bin', HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: owner.stdout })[Symbol.asyncIterator]();
  return { owner, lines, closed: once(owner, 'close') };
}

const readProcess = promisify(execFile);

async function running(pid) {
  try {
    const { stdout } = await readProcess('/bin/ps', ['-p', String(pid), '-o', 'stat=']);
    return Boolean(stdout.trim()) && !stdout.trim().startsWith('Z');
  } catch (error) {
    if (error.code === 1 && !error.stdout.trim()) return false;
    throw error;
  }
}

async function waitForExit(pid) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!await running(pid)) return;
    // real-wait: The OS reaps a reparented process asynchronously, outside the test runner.
    await delay(20);
  }
  assert.fail(`Owned process ${pid} remained running after its owner died`);
}

test('owner death reaps only its Codex group, while a live owner still supports stdio and graceful exit', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-codex-owner-'));
  const crashed = startOwner(root, 'ignore');
  const live = startOwner(root, 'pipe');
  let stale;
  let healthy;
  try {
    const staleGuard = Number((await crashed.lines.next()).value);
    stale = JSON.parse((await crashed.lines.next()).value);
    const healthyGuard = Number((await live.lines.next()).value);
    healthy = JSON.parse((await live.lines.next()).value);
    assert.ok(Number.isSafeInteger(staleGuard) && staleGuard > 1);
    assert.ok(Number.isSafeInteger(healthyGuard) && healthyGuard > 1);
    assert.ok(await running(staleGuard));
    assert.ok(await running(healthyGuard));
    assert.ok(await running(stale.codex));
    assert.ok(await running(stale.tool));
    assert.ok(await running(healthy.codex));

    assert.equal(crashed.owner.kill('SIGKILL'), true);
    assert.deepEqual(await crashed.closed, [null, 'SIGKILL']);
    await Promise.all([waitForExit(stale.codex), waitForExit(stale.tool), waitForExit(staleGuard)]);

    assert.ok(await running(healthy.tool));
    live.owner.stdin.write('ping\n');
    assert.equal((await live.lines.next()).value, 'pong');
    live.owner.stdin.end();
    assert.deepEqual(await live.closed, [0, null]);
    await Promise.all([waitForExit(healthy.codex), waitForExit(healthy.tool), waitForExit(healthyGuard)]);
  } finally {
    for (const { owner } of [crashed, live]) {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    }
    for (const group of [stale, healthy]) {
      if (group && await running(group.codex)) {
        try { process.kill(-group.codex, 'SIGKILL'); } catch {}
      }
    }
    await rm(root, { recursive: true, force: true });
  }
});
