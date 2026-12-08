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

function startOwner(cwd, stdin, keepAlive = false) {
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
    if (${keepAlive}) process.stdin.resume();
    child.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0);
      if (${keepAlive}) console.log('codex exited');
      else process.stdin.destroy();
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

async function processState(pid) {
  try {
    const { stdout } = await readProcess('/bin/ps', ['-p', String(pid), '-o', 'stat=']);
    return stdout.trim();
  } catch (error) {
    if (error.code === 1 && !error.stdout.trim()) return '';
    throw error;
  }
}

async function running(pid) {
  const state = await processState(pid);
  return Boolean(state) && !state.startsWith('Z');
}

async function waitForProcess(condition, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) return;
    // real-wait: The OS changes process state asynchronously, outside the test runner.
    await delay(20);
  }
  assert.fail(description);
}

function waitForExit(pid) {
  return waitForProcess(async () => !await running(pid), `Owned process ${pid} remained running`);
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

test('Codex root exit reaps remaining tools while the host is still alive', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-codex-root-exit-'));
  const host = startOwner(root, 'ignore', true);
  let group;
  try {
    const guard = Number((await host.lines.next()).value);
    group = JSON.parse((await host.lines.next()).value);
    assert.ok(await running(group.tool));
    process.kill(group.codex, 'SIGKILL');
    assert.equal((await host.lines.next()).value, 'codex exited');
    await Promise.all([waitForExit(group.tool), waitForExit(guard)]);
    assert.ok(await running(host.owner.pid));
  } finally {
    host.owner.kill('SIGKILL');
    await host.closed;
    if (group && await running(group.tool)) {
      try { process.kill(-group.codex, 'SIGKILL'); } catch {}
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('host death reaps the group if Codex exits before the host can observe it', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-codex-unobserved-exit-'));
  const host = startOwner(root, 'ignore', true);
  let group;
  try {
    const guard = Number((await host.lines.next()).value);
    group = JSON.parse((await host.lines.next()).value);
    assert.equal(host.owner.kill('SIGSTOP'), true);
    await waitForProcess(async () => (await processState(host.owner.pid)).startsWith('T'), 'Fixture host did not stop');
    process.kill(group.codex, 'SIGKILL');
    await waitForExit(group.codex);
    assert.ok(await running(group.tool));
    assert.ok(await running(guard));
    host.owner.kill('SIGKILL');
    assert.deepEqual(await host.closed, [null, 'SIGKILL']);
    await Promise.all([waitForExit(group.tool), waitForExit(guard)]);
  } finally {
    if (host.owner.exitCode === null && host.owner.signalCode === null) host.owner.kill('SIGKILL');
    await host.closed;
    if (group && await running(group.tool)) {
      try { process.kill(-group.codex, 'SIGKILL'); } catch {}
    }
    await rm(root, { recursive: true, force: true });
  }
});
