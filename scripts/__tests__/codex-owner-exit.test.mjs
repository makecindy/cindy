import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const runner = new URL('../../packages/maker-core/src/agents/codex/spawn-owned-codex.ts', import.meta.url);
const posixGuard = process.platform === 'darwin' || process.platform === 'linux';
const ioDeadlineMs = 2_000;
const silentProbe = process.env.CINDY_CODEX_SILENT_FIXTURE === '1';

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
  if (process.argv[2] !== 'silent') console.log('ready');
`;

function startOwner(cwd, stdin, keepAlive = false, silent = false) {
  const owner = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { getCodexOwnerGuard, spawnOwnedCodex } from ${JSON.stringify(runner.href)};
    const child = spawnOwnedCodex(process.execPath, [
      '--input-type=module', '-e', ${JSON.stringify(fakeCodex)}, ${JSON.stringify(stdin)}, ${JSON.stringify(silent ? 'silent' : 'ready')}
    ], { stdio: [${JSON.stringify(stdin)}, 'pipe', 'pipe'] });
    console.log(child.pid);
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
  const output = createInterface({ input: owner.stdout });
  const fixture = { owner, output, lines: output[Symbol.asyncIterator](), closed: once(owner, 'close'), members: [] };
  output.once('line', line => {
    const pid = Number(line);
    if (Number.isSafeInteger(pid) && pid > 1) fixture.rootPid = pid;
  });
  return fixture;
}

async function withDeadline(promise, description, milliseconds = ioDeadlineMs) {
  let timer;
  try {
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), milliseconds);
    });
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function readLine(fixture, description, milliseconds) {
  const next = await withDeadline(fixture.lines.next(), description, milliseconds);
  assert.equal(next.done, false, `Fixture closed before ${description}`);
  return next.value;
}

async function describeGroup(fixture) {
  const root = Number(await readLine(fixture, 'fixture root PID'));
  const guard = Number(await readLine(fixture, 'guard handshake'));
  const group = JSON.parse(await readLine(fixture, 'tool PID'));
  assert.ok(Number.isSafeInteger(root) && root > 1);
  assert.ok(Number.isSafeInteger(guard) && guard > 1 && guard !== root);
  assert.ok(Number.isSafeInteger(group.tool) && group.tool > 1 && group.tool !== guard && group.tool !== root);
  assert.equal(group.codex, root);
  fixture.members = [guard, group.tool];
  return { ...group, guard };
}

const readProcess = promisify(execFile);

async function processField(pid, field) {
  try {
    const { stdout } = await readProcess('/bin/ps', ['-p', String(pid), '-o', field], { timeout: 500 });
    return stdout.trim();
  } catch (error) {
    if (error.code === 1 && !error.stdout.trim()) return '';
    throw error;
  }
}

async function running(pid) {
  const state = await processField(pid, 'stat=');
  return Boolean(state) && !state.startsWith('Z');
}

async function waitForProcess(condition, description) {
  const deadline = performance.now() + ioDeadlineMs;
  do {
    if (await condition()) return;
    // real-wait: The OS changes process state asynchronously, outside the test runner.
    await delay(20);
  } while (performance.now() < deadline);
  assert.fail(description);
}

function waitForExit(pid) {
  return waitForProcess(async () => !await running(pid), `Owned process ${pid} remained running`);
}

function killOwnedGroup(group) {
  try {
    process.kill(-group, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function reapOwnedPids(rootPid, members) {
  const ownedPids = [rootPid, ...members].filter(Boolean);
  for (const pid of ownedPids) {
    if (await running(pid) && await processField(pid, 'pgid=') === String(rootPid)) {
      try {
        killOwnedGroup(rootPid);
      } catch (error) {
        if (error.code !== 'EPERM') throw error;
        await Promise.all(ownedPids.map(waitForExit));
        return;
      }
      break;
    }
  }
  await Promise.all(ownedPids.map(waitForExit));
}

async function cleanupFixture(fixture) {
  const { owner, rootPid, members } = fixture;
  try {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    try {
      await withDeadline(fixture.closed, 'fixture host exit');
    } finally {
      await reapOwnedPids(rootPid, members);
    }
  } finally {
    fixture.output.close();
    owner.stdin.destroy();
    owner.stdout.destroy();
    owner.unref();
  }
}

test('owner death reaps only its Codex group, while a live owner still supports stdio and graceful exit', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-codex-owner-'));
  const crashed = startOwner(root, 'ignore');
  const live = startOwner(root, 'pipe');
  try {
    const stale = await describeGroup(crashed);
    const healthy = await describeGroup(live);
    await readLine(crashed, 'fixture readiness');
    await readLine(live, 'fixture readiness');
    assert.ok(await running(stale.guard));
    assert.ok(await running(healthy.guard));
    assert.ok(await running(stale.codex));
    assert.ok(await running(stale.tool));
    assert.ok(await running(healthy.codex));

    assert.equal(crashed.owner.kill('SIGKILL'), true);
    assert.deepEqual(await withDeadline(crashed.closed, 'crashed host exit'), [null, 'SIGKILL']);
    await Promise.all([waitForExit(stale.codex), waitForExit(stale.tool), waitForExit(stale.guard)]);

    assert.ok(await running(healthy.tool));
    live.owner.stdin.write('ping\n');
    assert.equal(await readLine(live, 'pong'), 'pong');
    live.owner.stdin.end();
    assert.deepEqual(await withDeadline(live.closed, 'healthy host exit'), [0, null]);
    await Promise.all([waitForExit(healthy.codex), waitForExit(healthy.tool), waitForExit(healthy.guard)]);
  } finally {
    try {
      const results = await Promise.allSettled([cleanupFixture(crashed), cleanupFixture(live)]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('Codex root exit reaps remaining tools while the host is still alive', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-codex-root-exit-'));
  const host = startOwner(root, 'ignore', true);
  try {
    const group = await describeGroup(host);
    await readLine(host, 'fixture readiness');
    assert.ok(await running(group.tool));
    process.kill(group.codex, 'SIGKILL');
    assert.equal(await readLine(host, 'observed Codex exit'), 'codex exited');
    await Promise.all([waitForExit(group.tool), waitForExit(group.guard)]);
    assert.ok(await running(host.owner.pid));
  } finally {
    try {
      await cleanupFixture(host);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('host death reaps the group if Codex exits before the host can observe it', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-codex-unobserved-exit-'));
  const host = startOwner(root, 'ignore', true);
  try {
    const group = await describeGroup(host);
    await readLine(host, 'fixture readiness');
    assert.equal(host.owner.kill('SIGSTOP'), true);
    await waitForProcess(async () => (await processField(host.owner.pid, 'stat=')).startsWith('T'), 'Fixture host did not stop');
    process.kill(group.codex, 'SIGKILL');
    await waitForExit(group.codex);
    assert.ok(await running(group.tool));
    assert.ok(await running(group.guard));
    host.owner.kill('SIGKILL');
    assert.deepEqual(await withDeadline(host.closed, 'fixture host exit'), [null, 'SIGKILL']);
    await Promise.all([waitForExit(group.tool), waitForExit(group.guard)]);
  } finally {
    try {
      await cleanupFixture(host);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

if (silentProbe) {
  test('silent fixture probe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cindy-codex-silent-'));
    const fixture = startOwner(root, 'ignore', true, true);
    try {
      const group = await describeGroup(fixture);
      const pids = [fixture.owner.pid, group.codex, group.guard, group.tool];
      for (const pid of pids) assert.ok(await running(pid));
      console.log('fixture-pids', JSON.stringify(pids));
      await readLine(fixture, 'fixture readiness', 300);
    } finally {
      try {
        await cleanupFixture(fixture);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
}

function readProbePids(transcript) {
  const recorded = /^# fixture-pids (\[.+\])$/m.exec(transcript);
  if (!recorded) return [];
  const pids = JSON.parse(recorded[1]);
  assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 1), transcript);
  return pids;
}

test('a fixture without readiness fails within its deadline and the test runner exits on its own', {
  skip: !posixGuard, timeout: 10_000,
}, async () => {
  const env = { ...process.env, CINDY_CODEX_SILENT_FIXTURE: '1' };
  delete env.NODE_TEST_CONTEXT;
  const probe = spawn(process.execPath, [
    '--test', '--test-reporter=tap', '--test-name-pattern', '^silent fixture probe$', fileURLToPath(import.meta.url),
  ], {
    detached: true,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(probe, 'close');
  let transcript = '';
  for (const stream of [probe.stdout, probe.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => { transcript += chunk; });
  }
  try {
    assert.deepEqual(await withDeadline(closed, 'probe runner exit without intervention', 8_000), [1, null], transcript);
    assert.match(transcript, /Timed out waiting for fixture readiness/);
    const pids = readProbePids(transcript);
    assert.equal(new Set(pids).size, 4, transcript);
    for (const pid of pids) assert.equal(await running(pid), false, `Fixture process ${pid} outlived the runner`);
  } finally {
    try {
      if (probe.pid && probe.exitCode === null && probe.signalCode === null) {
        killOwnedGroup(probe.pid);
        try {
          await withDeadline(closed, 'forced probe shutdown');
        } finally {
          const [, rootPid, ...members] = readProbePids(transcript);
          if (rootPid) await reapOwnedPids(rootPid, members);
        }
      }
    } finally {
      probe.stdout.destroy();
      probe.stderr.destroy();
      probe.unref();
    }
  }
});
