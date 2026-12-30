import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnHostPiSubagentRunner } from './pi-subagent-runner.ts';
import { probeProcessStartTimeSec, startParentWatchdog } from './pi-subagent-parent-watchdog.cts';
import { createHostAgentGraph } from './runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));

function fixtureRunnerEnv(root) {
  const env = { PATH: process.env.PATH ?? '', HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home') };
  for (const key of ['TMPDIR', 'TSX_DISABLE_CACHE']) if (process.env[key] !== undefined) env[key] = process.env[key];
  if (process.platform === 'win32') {
    for (const [key, dir] of [['TEMP', 'temp'], ['TMP', 'temp'], ['APPDATA', 'app-data'], ['LOCALAPPDATA', 'local-app-data']]) {
      env[key] = path.join(root, dir);
      fs.mkdirSync(env[key], { recursive: true });
    }
    for (const key of ['SystemRoot', 'windir']) if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function directoryEntries(root, dir = root) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    const stat = fs.lstatSync(file);
    const type = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : stat.isSymbolicLink() ? 'symlink' : 'other';
    const row = { path: path.relative(root, file), type, ...(stat.isFile() ? { bytes: stat.size } : {}) };
    return [row, ...(stat.isDirectory() ? directoryEntries(root, file) : [])];
  });
}

function diagnoseRunnerDirectories(t, root) {
  if (process.platform !== 'win32') return;
  for (const dir of ['temp', 'app-data', 'local-app-data']) {
    const directory = path.join(root, dir);
    t.diagnostic(JSON.stringify({ directory, entries: directoryEntries(directory) }));
  }
}

function stageRun(root, runId) {
  const runDir = path.join(root, 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  const status = path.join(root, 'status.json');
  const stagedStatus = `${status}.tmp`;
  fs.writeFileSync(path.join(runDir, 'runner.cjs'), `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(stagedStatus)}, JSON.stringify({
  connected: process.connected, send: typeof process.send, argv: process.argv.slice(1),
  home: process.env.HOME, parentOnly: process.env.CINDY_TEST_PARENT_ONLY ?? null,
  tsxDisableCache: process.env.TSX_DISABLE_CACHE ?? null,
}));
// Publish only complete JSON: the parent waits for status.json to appear.
fs.renameSync(${JSON.stringify(stagedStatus)}, ${JSON.stringify(status)});
setInterval(() => {}, 1000);
`);
  fs.writeFileSync(path.join(runDir, 'config.json'), '{}');
  return { runDir, status, request: {
    runId, runDir, runnerFile: path.join(runDir, 'runner.cjs'), configFile: path.join(runDir, 'config.json'),
    cwd: root, env: fixtureRunnerEnv(root),
  } };
}

const waitFor = async (predicate, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('the runner is ready once, loses its IPC channel before loading, and stops through its handle', async t => {
  let runner;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-runner-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const controlRoot = process.platform === 'win32' ? path.join(root, 'powershell-control') : null;
  const controlHome = controlRoot ? path.join(controlRoot, 'home') : null;
  let controlRun;
  try {
    if (controlRoot) {
      fs.mkdirSync(controlHome, { recursive: true });
      const result = await new Promise(resolve => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$null'], {
          cwd: controlRoot, env: fixtureRunnerEnv(controlRoot), windowsHide: true, encoding: 'utf8', timeout: 30_000,
        }, (error, stdout, stderr) => resolve({
          error: error ?? undefined, status: error ? error.code : 0,
          signal: error?.signal ?? null, stdout, stderr,
        }));
      });
      controlRun = { status: result.status, signal: result.signal,
        error: result.error ? { code: result.error.code, message: result.error.message } : null,
        stdout: result.stdout, stderr: result.stderr };
      const detail = JSON.stringify({ home, entries: directoryEntries(home),
        controlHome, controlEntries: directoryEntries(controlHome), controlRun });
      assert.equal(result.error, undefined, detail);
      assert.equal(result.status, 0, detail);
    }
    const { status, request } = stageRun(root, 'run-1');
    process.env.CINDY_TEST_PARENT_ONLY = 'parent-only';
    runner = spawnHostPiSubagentRunner(request);
    const spawned = new Promise((resolve, reject) => {
      runner.once('spawn', resolve);
      runner.once('error', reject);
      runner.once('exit', code => reject(new Error(`exited before ready (${code})`)));
    });
    await spawned;
    await waitFor(() => fs.existsSync(status));
    const seen = JSON.parse(fs.readFileSync(status, 'utf8'));
    assert.equal(seen.connected, false);
    assert.deepEqual(seen.argv, [request.runnerFile, request.configFile]);
    assert.equal(seen.home, request.env.HOME);
    assert.equal(seen.parentOnly, null);
    assert.equal(seen.tsxDisableCache, process.env.TSX_DISABLE_CACHE ?? null);
    const pid = runner.pid;
    assert.ok(pid && alive(pid));
    const exited = new Promise(resolve => runner.once('exit', (code, signal) => resolve({ code, signal })));
    assert.equal(runner.kill('SIGTERM'), true);
    assert.deepEqual(await exited, process.platform === 'win32'
      ? { code: 1, signal: null } : { code: null, signal: 'SIGTERM' });
    assert.equal(runner.killed, true);
    assert.equal(alive(pid), false);
    const entries = directoryEntries(home);
    const controlEntries = controlHome ? directoryEntries(controlHome) : [];
    const detail = JSON.stringify({ home, entries, controlHome, controlEntries });
    assert.deepEqual(entries.filter(entry => entry.type !== 'directory'), [], detail);
    assert.deepEqual(controlEntries.filter(entry => entry.type !== 'directory'), [], detail);
    const allowedDirs = new Set(controlEntries.map(entry => entry.path));
    for (const entry of entries) {
      assert.ok(allowedDirs.has(entry.path), detail);
    }
    if (process.platform === 'win32') {
      assert.deepEqual(entries, [], detail);
    }
  } finally {
    if (runner && !runner.killed) runner.kill('SIGKILL');
    delete process.env.CINDY_TEST_PARENT_ONLY;
    t.diagnostic(JSON.stringify({ home, entries: directoryEntries(home) }));
    diagnoseRunnerDirectories(t, root);
    if (controlRoot) {
      t.diagnostic(JSON.stringify({ home: controlHome, entries: directoryEntries(controlHome), controlRun }));
      diagnoseRunnerDirectories(t, controlRoot);
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('paths outside the declared run directory are refused before any process starts', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-runner-')));
  try {
    const { request } = stageRun(root, 'run-2');
    let forks = 0;
    const forkStub = () => { forks += 1; throw new Error('must not fork'); };
    assert.throws(() => spawnHostPiSubagentRunner({ ...request, runId: 'other' }, forkStub), /paths are invalid/);
    assert.throws(() => spawnHostPiSubagentRunner({ ...request, configFile: path.join(root, 'config.json') }, forkStub), /paths are invalid/);
    assert.equal(forks, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


const runnerEntry = path.join(here, '../../../../packages/maker-core/src/agents/pi/cindy-subagent-runner-source.ts');
const sourceModule = await import(pathToFileURL(runnerEntry).href);
const sourceRunner = (sourceModule.default ?? sourceModule).CINDY_SUBAGENT_RUNNER_SOURCE;
const { outputFiles: [runnerModule] } = await build({
  entryPoints: [runnerEntry], bundle: true, format: 'esm', platform: 'node', target: 'node22', write: false,
});
const { CINDY_SUBAGENT_RUNNER_SOURCE } = await import(`data:text/javascript;base64,${Buffer.from(runnerModule.text).toString('base64')}`);

// The Host runs the actual runner with a fake Pi. In parallel mode each child waits at a barrier
// after receiving its own prompt; serial dispatch cannot accidentally pass the test.
function stageRealRun(root, runId, { ignoreTerm = false, runnerSource = CINDY_SUBAGENT_RUNNER_SOURCE, parallel = false } = {}) {
  const runDir = path.join(root, 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  const piPids = path.join(root, `${runId}-pi.pids`);
  const prompts = path.join(root, 'prompts.jsonl');
  const release = path.join(root, 'release');
  const fakePi = path.join(root, `${runId}-fake-pi`);
  fs.writeFileSync(fakePi, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(`${fakePi}.cjs`, `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(piPids)}, process.pid + '\\n');
${parallel ? `
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function onData(chunk) {
  pending += chunk;
  const frames = pending.split('\\n');
  if (frames.length < 3) return;
  process.stdin.removeListener('data', onData);
  const state = JSON.parse(frames[0]);
  if (state.type !== 'get_state' || !state.id) throw new Error('Expected a Pi state request');
  process.stdout.write(JSON.stringify({ type: 'response', command: 'get_state', id: state.id, success: true, data: { thinkingLevel: 'medium' } }) + '\\n');
  const prompt = JSON.parse(frames[1]);
  if (prompt.type !== 'prompt') throw new Error('Expected a Pi RPC prompt');
  fs.appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(prompt.message) + '\\n');
  const barrier = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(release)})) return;
    clearInterval(barrier);
    for (const event of [
      { type: 'agent_start' },
      { type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'result:' + prompt.message }] } },
      { type: 'agent_settled' },
    ]) process.stdout.write(JSON.stringify(event) + '\\n');
  }, 20);
});` : `
process.stdin.resume();
setInterval(() => {}, 1000);`}
`);
  const runner = ignoreTerm
    ? `process.on('SIGTERM', () => {});
require('node:child_process').spawn(${JSON.stringify(fakePi)}, [], { stdio: 'ignore', detached: true }).unref();
setInterval(() => {}, 1000);
`
    : runnerSource;
  fs.writeFileSync(path.join(runDir, 'runner.cjs'), runner);
  const taskNames = parallel ? ['A', 'B'] : ['fixture'];
  fs.writeFileSync(path.join(runDir, 'config.json'), JSON.stringify({
    version: 1, runId, runDir, cwd: root, binary: parallel ? process.execPath : fakePi,
    ...(parallel ? { binaryPrefixArgs: [`${fakePi}.cjs`] } : {}),
    timeoutMs: 60_000, interactiveOwner: 'host',
    mode: parallel ? 'parallel' : 'single', concurrency: parallel ? 2 : 1,
    bridgeExtension: path.join(runDir, 'bridge.js'), childConfigHome: path.join(runDir, 'child-home'),
    tasks: taskNames.map((task, index) => ({
      childId: `child-${index + 1}`, agent: 'worker', task, tools: 'read', profilePrompt: 'fixture',
      provider: 'fixture', sessionId: `session-${index}`, sessionDir: path.join(runDir, 'sessions', `child-${index}`),
    })),
  }));
  return { piPids, prompts, release, request: {
    runId, runDir, runnerFile: path.join(runDir, 'runner.cjs'), configFile: path.join(runDir, 'config.json'),
    cwd: root, env: fixtureRunnerEnv(root),
  } };
}
const readPids = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : []);

for (const [mode, runnerSource] of [['tsx source', sourceRunner], ['release bundle', CINDY_SUBAGENT_RUNNER_SOURCE]]) {
  test(`parallel Pi tasks on ${mode} receive two prompts and finish independently`, { timeout: 25_000 }, async t => {
    assert.equal(typeof runnerSource, 'string');
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-parallel-')));
    t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    fs.mkdirSync(path.join(root, 'home'));
    const { prompts, release, request } = stageRealRun(root, 'parallel', { parallel: true, runnerSource });
    const resultPath = path.join(request.runDir, 'result.json');
    const runner = spawnHostPiSubagentRunner(request);
    let exited = false;
    const exit = new Promise(resolve => runner.once('exit', code => { exited = true; resolve(code); }));
    const readPrompts = () => fs.existsSync(prompts)
      ? fs.readFileSync(prompts, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line))
      : [];
    try {
      await waitFor(() => readPrompts().length === 2 || fs.existsSync(resultPath));
      if (fs.existsSync(resultPath)) assert.fail(fs.readFileSync(resultPath, 'utf8'));
      assert.deepEqual(readPrompts().sort(), ['A', 'B']);
      fs.writeFileSync(release, 'run both');
      await waitFor(() => fs.existsSync(resultPath));
      const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      assert.equal(result.state, 'completed');
      assert.deepEqual(result.tasks.map(task => [task.status, task.output, task.resultReady]), [
        ['completed', 'result:A', true], ['completed', 'result:B', true],
      ]);
      assert.equal(await exit, 0);
    } finally {
      if (!exited) { runner.kill('SIGTERM'); await exit; }
    }
  });
}

function hostPiGraph(root) {
  configureHostOwner({ userDataDir: root, ownerId: 'pi-runner-owner' });
  const harnessRoot = path.join(root, 'harnesses');
  const rgDir = path.join(harnessRoot, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(rgDir, { recursive: true });
  fs.writeFileSync(path.join(rgDir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  const graph = createHostAgentGraph({
    userDataDir: root, harnessRoot, gateway: null, piBinaryPath: path.join(root, 'pi'), mcpRuntime: mcp, mcpProviders: [],
    storage: {},
    providerConfig: {
      grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
      list: async () => [], readKey: () => null, oauth: { readCachedGenericOAuthAccessToken: () => null },
      codexAccounts: { setCodexAccountRetirement: () => {}, isOpenAiSubscriptionProviderId: id => id === 'openai' },
    },
  });
  return { graph, mcp };
}

const posixOnly = process.platform === 'win32'
  && 'the fake Pi is a script started without a shell, and Windows cannot deliver an ignorable SIGTERM';

for (const ending of ['terminate (account boundary, terminate action)', 'Host shutdown (Maker.shutdown)']) {
  test(`a real runner and its Pi child end through ${ending}`, { timeout: 60_000, skip: posixOnly }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-runner-')));
    fs.mkdirSync(path.join(root, 'home'));
    const { graph, mcp } = hostPiGraph(root);
    const { piPids, request } = stageRealRun(root, 'run-real');
    try {
      await graph.pi.launchSubagentRunner(request);
      const runner = graph.pi.subagentRunners.get('run-real');
      assert.ok(runner?.pid && alive(runner.pid));
      await waitFor(() => readPids(piPids).length === 1);
      const [piPid] = readPids(piPids);
      assert.ok(alive(piPid));
      if (ending.startsWith('terminate')) {
        assert.equal(await graph.pi.terminateSubagentRunner('run-real', request.runDir), true);
      } else {
        await graph.maker.shutdown();
      }
      await waitFor(() => !alive(runner.pid) && !alive(piPid));
      assert.equal(graph.pi.subagentRunners.has('run-real'), false);
    } finally {
      for (const pid of readPids(piPids)) if (alive(pid)) process.kill(pid, 'SIGKILL');
      await graph.maker.shutdown().catch(() => {});
      await mcp.close();
      configureHostOwner({ userDataDir: root, ownerId: null });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a runner that ignores SIGTERM is killed after the grace period; its detached child is not reaped', { timeout: 60_000, skip: posixOnly }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-runner-')));
  fs.mkdirSync(path.join(root, 'home'));
  const { graph, mcp } = hostPiGraph(root);
  const { piPids, request } = stageRealRun(root, 'run-stubborn', { ignoreTerm: true });
  try {
    await graph.pi.launchSubagentRunner(request);
    const runner = graph.pi.subagentRunners.get('run-stubborn');
    await waitFor(() => readPids(piPids).length === 1);
    const started = Date.now();
    assert.equal(await graph.pi.terminateSubagentRunner('run-stubborn', request.runDir), true);
    assert.ok(Date.now() - started >= 1_400, 'SIGKILL only after the SIGTERM grace period');
    assert.equal(alive(runner.pid), false);
    assert.equal(alive(readPids(piPids)[0]), true);
  } finally {
    for (const pid of readPids(piPids)) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await graph.maker.shutdown().catch(() => {});
    await mcp.close();
    configureHostOwner({ userDataDir: root, ownerId: null });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the parent watchdog reports a gone parent once and never a live one', async () => {
  const run = (facts, ticks) => new Promise(resolve => {
    let gone = 0;
    let n = 0;
    const stop = startParentWatchdog({
      parentPid: 4242, intervalMs: 2, probeEveryTicks: 3,
      readStartTimeSec: () => facts.start(n), isPidAlive: () => facts.alive(n), currentParentPid: () => facts.ppid(n),
      onParentGone: () => { gone += 1; },
    });
    const tick = setInterval(() => { n += 1; if (n >= ticks) { clearInterval(tick); stop(); resolve(gone); } }, 2);
  });
  const live = { start: () => 1_000, alive: () => true, ppid: () => 4242 };
  assert.equal(await run(live, 40), 0);
  assert.equal(await run({ ...live, ppid: n => (n > 5 ? 1 : 4242) }, 40), 1);
  assert.equal(await run({ ...live, alive: n => n <= 5 }, 40), 1);
  assert.equal(await run({ ...live, start: n => (n > 5 ? 2_000 : 1_000) }, 40), 1);
  assert.equal(await run({ ...live, start: n => (n === 0 ? 1_000 : null) }, 40), 0);
});

async function killHostThenWait(ignoreTerm) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pi-runner-')));
  fs.mkdirSync(path.join(root, 'home'));
  const { piPids, request } = stageRealRun(root, 'run-orphan', { ignoreTerm });
  const runnerPidFile = path.join(root, 'runner.pid');
  const parentScript = path.join(root, 'host.mjs');
  fs.writeFileSync(parentScript, `
import { spawnHostPiSubagentRunner } from ${JSON.stringify(path.join(here, 'pi-subagent-runner.ts'))};
import fs from 'node:fs';
const runner = spawnHostPiSubagentRunner(JSON.parse(process.argv[2]));
runner.once('spawn', () => fs.writeFileSync(${JSON.stringify(runnerPidFile)}, String(runner.pid)));
setInterval(() => {}, 1000);
`);
  const { spawn } = await import('node:child_process');
  const host = spawn(process.execPath, ['--import', 'tsx', parentScript, JSON.stringify(request)], { stdio: 'ignore', cwd: here });
  let runnerPid;
  try {
    await waitFor(() => fs.existsSync(runnerPidFile) && readPids(piPids).length === 1, 20_000);
    runnerPid = Number(fs.readFileSync(runnerPidFile, 'utf8'));
    const [piPid] = readPids(piPids);
    assert.ok(alive(runnerPid) && alive(piPid));
    host.kill('SIGKILL');
    const killedAt = Date.now();
    if (ignoreTerm) {
      await waitFor(() => !alive(runnerPid), 15_000);
      assert.ok(Date.now() - killedAt >= 4_000, 'the forced exit waits for the cleanup bound');
    } else {
      await waitFor(() => !alive(runnerPid) && !alive(piPid), 15_000);
    }
  } finally {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
    for (const pid of [runnerPid, ...readPids(piPids)]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a real runner and its Pi child end after the Host is killed', { timeout: 60_000, skip: posixOnly }, () => killHostThenWait(false));
test('a runner whose SIGTERM cleanup hangs still ends after the Host is killed', { timeout: 60_000, skip: posixOnly }, () => killHostThenWait(true));

test('the start-time probe reads this process', { timeout: 60_000 }, async t => {
  const started = (Date.now() - process.uptime() * 1000) / 1000;
  let probed = probeProcessStartTimeSec(process.pid);
  for (let retry = 0; probed === null && process.platform === 'win32' && retry < 2; retry++) {
    t.diagnostic(`PowerShell start-time query unavailable; retry ${retry + 1}/2`);
    await new Promise(resolve => setImmediate(resolve));
    probed = probeProcessStartTimeSec(process.pid);
  }
  assert.equal(typeof probed, 'number');
  assert.ok(Math.abs(probed - started) <= 3, `probed ${probed}, started ${started}`);
  assert.equal(probeProcessStartTimeSec(99_999_999), null);
});
