import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  chromiumProxyWorkerStdio, createChromiumProxyHelper, createChromiumProxyWorkerTransport, FIRST_BACKOFF_MS,
} from '../src/chromium-proxy.ts';
import { sharedProfileFingerprint } from '../src/agent/retirement-coordinator.ts';

if (process.platform !== 'darwin' && process.platform !== 'win32') {
  console.log('The Chromium proxy helper runs on macOS and Windows only; nothing to check here.');
  process.exit(0);
}

const hostDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const electron = createRequire(path.join(hostDir, '../desktop/package.json'))('electron');
const script = path.join(hostDir, 'src/chromium-proxy-worker.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-proxy-helper-e2e-'));
const diagnostics = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'cindy-proxy-helper-logs-'));
console.log(`Chromium proxy helper diagnostics: ${diagnostics}`);
const TEST_ARGS = ['--use-mock-keychain', '--no-proxy-server'];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const STDERR_MODE = 'pipe';
const TAIL_LINES = 50;

const PAC = 'function FindProxyForURL(url, host) { if (dnsDomainIs(host, ".intranet.test")) return "DIRECT"; return "PROXY 127.0.0.1:9"; }';
const pacServer = createServer((_request, response) => setTimeout(() => {
  response.writeHead(200, { 'content-type': 'application/x-ns-proxy-autoconfig' });
  response.end(PAC);
}, 400));
let testConfig;

const testSpawn = (binary, args, options) => spawn(binary, [...args, ...TEST_ARGS],
  { ...options, env: { ...options.env, CINDY_PROXY_WORKER_TEST_CONFIG: testConfig } });

async function check(name, run) {
  const started = Date.now();
  console.log(`START ${name}`);
  try {
    await run();
    console.log(`ok   ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const childRunning = child => child.pid !== undefined && child.exitCode === null && child.signalCode === null;

function trackChild(child) {
  const ipc = child.channel != null;
  let exit = null;
  let stdioClosed = false;
  let stderrClosed = !child.stderr;
  let cleanupComplete = false;
  const exited = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      exit = { code, signal, at: performance.now() };
      resolve();
    });
    child.on('error', () => { if (child.pid === undefined) resolve(); });
  });
  const closed = new Promise(resolve => child.once('close', () => {
    stdioClosed = true;
    resolve();
  }));
  const stderrDone = child.stderr && new Promise(resolve => child.stderr.once('close', () => {
    stderrClosed = true;
    resolve();
  }));
  const cleanedUp = (ipc ? Promise.all([exited, stderrDone]) : closed).then(() => { cleanupComplete = true; });
  return { child, exited, cleanedUp, observation: () => ({ exit, stdioClosed, stderrClosed, cleanupComplete }) };
}

async function within(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

async function stopTestChild({ child, cleanedUp }) {
  if (childRunning(child)) child.kill('SIGKILL');
  try {
    await within(cleanedUp, 3000, `child ${child.pid} did not finish cleanup`);
  } finally {
    if (child.connected) child.disconnect();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
}

async function closeTestHelper(helper, children) {
  try { await helper.close(); }
  finally { await Promise.all(children.map(stopTestChild)); }
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pid, ms) {
  for (const until = Date.now() + ms; Date.now() < until; await delay(100)) if (!isAlive(pid)) return true;
  return !isAlive(pid);
}

async function waitForRound(condition, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (!condition() && Date.now() < until) await delay(20);
  return condition();
}

async function checkStartupRound(run) {
  const profile = path.join(root, `race-${run}`);
  fs.mkdirSync(profile);
  const env = { ...process.env, CINDY_PROXY_WORKER_PROFILE: profile, CINDY_PROXY_WORKER_TEST_CONFIG: testConfig };
  delete env.ELECTRON_RUN_AS_NODE;
  const name = `round-${String(run).padStart(2, '0')}`;
  const logFile = path.join(diagnostics, `${name}.chromium.log`);
  const started = performance.now();
  const child = spawn(electron, [script, ...TEST_ARGS, '--enable-logging=file', `--log-file=${logFile}`],
    { stdio: chromiumProxyWorkerStdio(process.platform, STDERR_MODE), env });
  const tracked = trackChild(child);
  const transport = createChromiumProxyWorkerTransport(child, process.platform);
  let closeRequestedAt = null;
  let streamError = null;
  let cleanupTimedOut = false;
  let forcedStop = false;
  const stderr = [];
  const onError = error => { streamError ??= error; };
  child.on('error', onError);
  const errors = createInterface({ input: child.stderr });
  errors.on('error', onError);
  errors.on('line', line => {
    stderr.push(line.slice(-4096));
    if (stderr.length > TAIL_LINES) stderr.shift();
  });

  const answers = [];
  let readyAt = null;
  let id = 0;
  transport.listen((line) => {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    if (!value || typeof value !== 'object') return;
    if (value.ready === true && value.pid === child.pid) readyAt = answers.length;
    else if (Number.isSafeInteger(value.id) && value.id > 0 && value.id <= id) answers.push(value);
  }, onError);
  const ask = setInterval(() => {
    if (!childRunning(child) || streamError || !transport.canWrite()) return;
    transport.write(JSON.stringify({ id: ++id, method: 'resolve', url: 'https://api.example.test/v1' }),
      error => { if (error) onError(error); });
  }, 20);
  try {
    await waitForRound(() => {
      const { exit, cleanupComplete } = tracked.observation();
      return exit || cleanupComplete || streamError || (readyAt !== null && answers.slice(readyAt).some(a => a.result));
    }, 15_000);
  } finally {
    clearInterval(ask);
    if (transport.canWrite()) {
      closeRequestedAt = performance.now();
      transport.close();
    }
    if (!await waitForRound(() => tracked.observation().cleanupComplete, 1500)) {
      cleanupTimedOut = true;
      if (childRunning(child)) forcedStop = child.kill('SIGKILL');
      if (!await waitForRound(() => tracked.observation().cleanupComplete, 1500)) {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr.destroy();
        transport.unref();
        child.unref();
      }
    }
  }

  const { exit, stdioClosed, stderrClosed, cleanupComplete } = tracked.observation();
  const summary = { run, pid: child.pid ?? null, stderrMode: STDERR_MODE,
    exitCode: exit?.code ?? null, signal: exit?.signal ?? null, elapsedMs: exit && Math.round(exit.at - started),
    closeToExitMs: exit && closeRequestedAt !== null && exit.at >= closeRequestedAt ? Math.round(exit.at - closeRequestedAt) : null,
    stdioClosed, stderrClosed, cleanupComplete, cleanupTimedOut, forcedStop,
    streamError: streamError?.code ?? streamError?.message ?? null };
  console.log(`Chromium proxy helper ${JSON.stringify(summary)}`);
  fs.appendFileSync(path.join(diagnostics, 'rounds.jsonl'), `${JSON.stringify(summary)}\n`);
  fs.writeFileSync(path.join(diagnostics, `${name}.stderr.log`), stderr.join('\n'));

  try {
    assert.notEqual(readyAt, null, `run ${run}: ready`);
    const before = answers.slice(0, readyAt);
    assert.ok(before.length > 0, `run ${run}: received at least one answer before ready`);
    assert.ok(before.every(a => a.error === 'not_ready'), `run ${run}: before ready only not_ready (${JSON.stringify(before.slice(0, 3))})`);
    assert.ok(!answers.some(a => typeof a.result === 'string' && /DIRECT/.test(a.result)), `run ${run}: never DIRECT`);
    assert.ok(answers.some(a => a.result === 'PROXY 127.0.0.1:9'), `run ${run}: the PAC result`);
    if (streamError) throw streamError;
    if (forcedStop || exit?.signal === 'SIGKILL') throw new Error('helper was forcibly stopped instead of exiting after its transport closed');
    if (cleanupTimedOut) throw new Error('helper cleanup timed out after its transport closed');
  } catch (error) {
    const logTail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trimEnd().split(/\r?\n/).slice(-TAIL_LINES).join('\n') : '';
    console.error(`Chromium proxy helper run ${run} failed (stderr=${STDERR_MODE}): ${error.message}\n` +
      `stderr tail:\n${stderr.join('\n') || '(empty)'}\nChromium log tail:\n${logTail || '(empty or missing)'}`);
    throw error;
  }
}

try {
  await new Promise((resolve, reject) => {
    pacServer.once('error', reject);
    pacServer.listen(0, '127.0.0.1', resolve);
  });
  testConfig = JSON.stringify({ mode: 'pac_script', pacScript: `http://127.0.0.1:${pacServer.address().port}/proxy.pac` });

  await check('the Electron the Host ships has cookie encryption off', async () => {
    const fuses = createRequire(path.join(hostDir, '../desktop/package.json'))('@electron/fuses');
    const wire = await fuses.getCurrentFuseWire(process.platform === 'darwin' ? path.resolve(electron, '../../..') : electron);
    assert.equal(String.fromCharCode(wire[fuses.FuseV1Options.EnableCookieEncryption]), '0');
  });

  await check('20 starts: no answer before ready, never DIRECT, then the PAC result', async () => {
    const failed = [];
    for (let run = 1; run <= 20; run++) {
      try { await checkStartupRound(run); }
      catch (error) { failed.push(`run ${run}: ${error.message}`); }
    }
    if (failed.length) throw new Error(failed.join('; '));
  });

  await check('the Host side answers through Chromium and the PAC script, per host', async () => {
    const home = path.join(root, 'host-side');
    fs.mkdirSync(home);
    const children = [];
    const helper = createChromiumProxyHelper({ profileDir: home,
      spawnImpl: (binary, args, options) => {
        const child = testSpawn(binary, args, { ...options, env: {
          ...options.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        } });
        children.push(trackChild(child));
        return child;
      },
    });
    try {
      await helper.warmUp();
      assert.equal(await helper.resolveProxy('https://api.example.test/v1'), 'PROXY 127.0.0.1:9');
      assert.equal(await helper.resolveProxy('https://wiki.intranet.test/'), 'DIRECT');
      assert.equal(helper.state(), 'ready');
      const files = fs.readdirSync(path.join(root, 'host-side', 'proxy-helper'), { recursive: true }).map(String);
      assert.ok(!files.some(file => /(^|[\\/])Cookies$/.test(file) || file.includes('cindy-proxy-helper')), files.join(', '));
    } finally { await closeTestHelper(helper, children); }
    assert.equal(helper.state(), 'stopped');
    assert.deepEqual(fs.readdirSync(home), ['proxy-helper'], 'no caches, logs or saved state elsewhere in HOME');
  });

  await check('the handover check of the profile gives one answer, with the helper off, running or closed', async () => {
    const profile = path.join(fs.realpathSync.native(root), 'handover-check');
    const folder = path.join(profile, 'proxy-helper');
    const contents = () => fs.readdirSync(folder, { recursive: true }).map(String).sort()
      .map(name => `${name} ${fs.statSync(path.join(folder, name), { throwIfNoEntry: false })?.mtimeMs}`).join('\n');
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile, 'settings.json'), '{}');
    const expected = await sharedProfileFingerprint(profile);
    let before = '';
    for (let start = 1; start <= 3; start++) {
      const children = [];
      const helper = createChromiumProxyHelper({ profileDir: profile, spawnImpl: (...args) => {
        const child = testSpawn(...args);
        children.push(trackChild(child));
        return child;
      } });
      try {
        await helper.warmUp();
        assert.equal(helper.state(), 'ready');
        assert.equal(await sharedProfileFingerprint(profile), expected, `start ${start}: running`);
      } finally { await closeTestHelper(helper, children); }
      assert.equal(await sharedProfileFingerprint(profile), expected, `start ${start}: closed`);
      const after = contents();
      assert.notEqual(after, before, `start ${start}: the helper wrote to its folder`);
      before = after;
    }
  });

  if (process.platform === 'win32') await check('the Windows takeover check sees a running helper, and knows it from any other Electron program', async () => {
    const source = fs.readFileSync(new URL('../src/agent/windows-production-cutover.ts', import.meta.url), 'utf8');
    const query = source.slice(source.indexOf('$rows = @('), source.indexOf('$handles = @()'))
      .replace(/^if \(\$null -eq \$child.*$/m, '');
    const profile = path.join(fs.realpathSync.native(root), 'takeover-check');
    fs.mkdirSync(profile);
    const look = async () => {
      const { stdout } = await promisify(execFile)(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', `$root = $env:CINDY_CUTOVER_ROOT; $helper = 0; $hostId = ${process.pid}
          ${query}
          [pscustomobject]@{writers=$writers; onlyProxyHelper=($other.Count -eq 0)} | ConvertTo-Json -Compress`],
        { windowsHide: true, env: { ...process.env, CINDY_CUTOVER_ROOT: profile } });
      return JSON.parse(stdout);
    };
    assert.deepEqual((await look()).writers, []);
    const children = [];
    const helper = createChromiumProxyHelper({ profileDir: profile, spawnImpl: (binary, args, options) => {
      const child = spawn(binary, args, options);
      children.push(trackChild(child));
      return child;
    } });
    const other = path.join(root, 'another-program.cjs');
    fs.writeFileSync(other, `const { app } = require('electron'); app.setPath('userData', ${JSON.stringify(path.join(root, 'another-program'))}); process.on('disconnect', () => app.quit());`);
    try {
      await helper.warmUp();
      assert.equal(helper.state(), 'ready');
      const running = await look();
      assert.ok(running.writers.includes(children[0].child.pid), JSON.stringify(running));
      assert.equal(running.onlyProxyHelper, true, JSON.stringify(running));
      const program = trackChild(spawn(electron, [other], { stdio: chromiumProxyWorkerStdio(process.platform, STDERR_MODE), windowsHide: true }));
      try {
        const both = await look();
        assert.ok(both.writers.includes(program.child.pid), JSON.stringify(both));
        assert.equal(both.onlyProxyHelper, false, JSON.stringify(both));
      } finally { await stopTestChild(program); }
    } finally { await closeTestHelper(helper, children); }
    assert.deepEqual((await look()).writers, []);
  });

  await check('a crashed helper: no answer meanwhile, started again after the backoff', async () => {
    const children = [];
    const helper = createChromiumProxyHelper({ profileDir: path.join(root, 'crash'),
      spawnImpl: (...args) => {
        const child = testSpawn(...args);
        children.push(trackChild(child));
        return child;
      } });
    try {
      for (const until = Date.now() + 15_000; Date.now() < until; await delay(100)) {
        if (await helper.resolveProxy('https://api.example.test/').catch(() => null)) break;
      }
      const first = children[0];
      if (!first || !childRunning(first.child) || !first.child.kill('SIGKILL')) {
        throw new Error('the first helper exited before the crash step');
      }
      await within(first.exited, 3000, 'the crashed helper did not exit');
      await delay(50);
      assert.equal(helper.state(), 'backoff');
      await assert.rejects(helper.resolveProxy('https://api.example.test/'), /restarting/);
      await delay(FIRST_BACKOFF_MS + 100);
      let answer;
      for (const until = Date.now() + 15_000; Date.now() < until && !answer; await delay(100)) {
        answer = await helper.resolveProxy('https://api.example.test/').catch(() => undefined);
      }
      assert.equal(answer, 'PROXY 127.0.0.1:9');
      assert.equal(children.length, 2);
    } finally { await closeTestHelper(helper, children); }
  });

  await check('the helper does not outlive a Host that is killed', async () => {
    const parentScript = path.join(root, 'parent.mjs');
    fs.writeFileSync(parentScript, `
      import { spawn } from 'node:child_process';
      const { createChromiumProxyHelper } = await import(${JSON.stringify(new URL('../src/chromium-proxy.ts', import.meta.url).href)});
      let pid;
      const helper = createChromiumProxyHelper({ profileDir: ${JSON.stringify(path.join(root, 'orphan'))},
        spawnImpl: (binary, args, options) => { const c = spawn(binary, [...args, ${TEST_ARGS.map(a => JSON.stringify(a)).join(', ')}],
          { ...options, env: { ...options.env, CINDY_PROXY_WORKER_TEST_CONFIG: ${JSON.stringify(testConfig)} } }); pid = c.pid; return c; } });
      let answer;
      for (const until = Date.now() + 15_000; Date.now() < until && !answer; ) {
        answer = await helper.resolveProxy('https://api.example.test/').catch(() => null);
        if (!answer) await new Promise(r => setTimeout(r, 100));
      }
      if (!answer) { await helper.close(); throw new Error('helper did not answer before the parent-death test'); }
      console.log(JSON.stringify({ pid }));
      setInterval(() => {}, 1000);
    `);
    const parent = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', parentScript],
      { cwd: hostDir, stdio: ['ignore', 'pipe', 'inherit'] });
    const trackedParent = trackChild(parent);
    try {
      const output = createInterface({ input: parent.stdout });
      const line = await within(new Promise((resolve, reject) => {
        output.once('line', resolve);
        output.once('error', reject);
        trackedParent.exited.then(() => reject(new Error('the parent exited early')));
      }), 25_000, 'the parent did not report a helper pid');
      const { pid } = JSON.parse(line);
      assert.ok(isAlive(pid), 'the helper runs');
      parent.kill('SIGKILL');
      assert.ok(await gone(pid, 10_000), 'the helper quit after its Host was killed');
    } finally { await stopTestChild(trackedParent); }
  });
} finally {
  if (pacServer.listening) {
    const closed = new Promise(resolve => pacServer.close(resolve));
    pacServer.closeAllConnections();
    await closed;
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

console.log(process.exitCode ? 'Chromium proxy helper acceptance FAILED' : 'Chromium proxy helper acceptance passed');
