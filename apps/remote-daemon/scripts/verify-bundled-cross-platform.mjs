import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { on, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const daemonBundle = path.resolve(process.argv[2] || 'daemon.mjs');
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-xplat-daemon-'));
const daemonRoot = path.join(tmpRoot, 'daemon-root');
const currentLink = path.join(daemonRoot, 'current');
const stateDir = path.join(daemonRoot, 'state');
const supervisorFile = path.join(stateDir, 'supervisor.mjs');
const releaseLauncherName = 'cindy-remote-launcher.exe';
const taskLauncherName = 'cindy-remote-launcher-v2.exe';
let supervisor;
let lines;
let stderr = '';

async function makeRelease(version, broken = false) {
  const dir = path.join(tmpRoot, 'rel-' + version);
  await fs.mkdir(dir);
  const entry = path.join(dir, 'daemon.mjs');
  if (broken) await fs.writeFile(entry, 'import "./missing-dependency.mjs";\n');
  else await fs.copyFile(daemonBundle, entry);
  const files = ['daemon.mjs'];
  if (process.platform === 'win32') {
    await fs.mkdir(path.join(dir, 'native'));
    await fs.writeFile(path.join(dir, 'native', releaseLauncherName), 'launcher fixture');
    files.push(`native/${releaseLauncherName}`);
  }
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const bytes = await fs.readFile(path.join(dir, file));
    hash.update(`F:${file}\0`).update(String(bytes.length)).update('\0').update(bytes).update('\n');
  }
  return { version, dir, sha256: hash.digest('hex') };
}

function startSupervisor() {
  supervisor = spawn(process.execPath, [supervisorFile, 'supervise', '--root', daemonRoot, '--synthetic'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  supervisor.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  lines = on(readline.createInterface({ input: supervisor.stdout }), 'line', {
    close: ['close'],
    signal: AbortSignal.timeout(20_000),
  });
}

async function nextDaemon(version) {
  const next = await lines.next();
  if (next.done) throw new Error('supervisor exited before daemon started: ' + stderr);
  const parsed = JSON.parse(next.value[0]);
  assert.equal(parsed.event, 'started');
  assert.equal(parsed.endpoint.daemonVersion, version);
  return parsed.endpoint;
}

function headers(endpoint, token) {
  return { authorization: 'Bearer ' + token, 'x-cindy-daemon-instance': endpoint.instanceId };
}

async function stage(endpoint, token, release) {
  const response = await fetch(endpoint.url + '/api/upgrade/stage', {
    method: 'POST',
    headers: { ...headers(endpoint, token), 'content-type': 'application/json' },
    body: JSON.stringify({ version: release.version, sourceDir: release.dir, sha256: release.sha256 }),
  });
  assert.equal(response.status, 200, await response.text());
}

try {
  const versionInfo = JSON.parse(execFileSync(process.execPath, [daemonBundle, 'version'], { encoding: 'utf8' }));
  assert.equal(versionInfo.name, 'cindy-remote-daemon');

  const release1 = await makeRelease('0.1.0');
  const installed = JSON.parse(execFileSync(process.execPath, [
    daemonBundle, 'install-service', '--root', daemonRoot, '--version', release1.version,
    '--source', release1.dir, '--sha256', release1.sha256, '--no-register',
  ], { encoding: 'utf8', env: { ...process.env, HOME: tmpRoot, USERPROFILE: tmpRoot } }));
  assert.equal(installed.installedVersion, '0.1.0');
  assert.equal(installed.spec.platform, process.platform);
  if (process.platform === 'win32') {
    const taskLauncher = path.join(stateDir, taskLauncherName);
    assert.equal(await fs.readFile(taskLauncher, 'utf8'), 'launcher fixture');
    assert.ok(installed.spec.content.includes(`-Execute '${taskLauncher.replaceAll("'", "''")}'`));
  }
  assert.match(installed.spec.content, /supervisor\.mjs/);
  const recordFile = path.join(stateDir, 'upgrade-state.json');

  const unbootable = spawnSync(process.execPath, [
    path.join(currentLink, 'daemon.mjs'), 'start', '--managed', '--root', daemonRoot, '--version', '0.1.0',
  ], { encoding: 'utf8', timeout: 12_000, env: { ...process.env, CINDY_REMOTE_MEDIA_BIN: '' } });
  assert.notEqual(unbootable.status, 0);
  assert.match(unbootable.stderr, /NATIVE_MEDIA_BINARY_MISSING/);
  assert.equal(JSON.parse(await fs.readFile(recordFile, 'utf8')).pendingCommitVersion, '0.1.0');

  startSupervisor();
  const first = await nextDaemon('0.1.0');
  const token = (await fs.readFile(path.join(stateDir, 'daemon-api-token'), 'utf8')).trim();
  assert.equal((await fetch(first.url + '/health')).status, 200);
  assert.equal((await fetch(first.url + '/api/status')).status, 401);
  assert.equal((await fetch(first.url + '/api/status', { headers: headers(first, token) })).status, 200);

  await stage(first, token, await makeRelease('0.2.0'));
  const second = await nextDaemon('0.2.0');
  assert.notEqual(second.instanceId, first.instanceId);
  const status = await (await fetch(second.url + '/api/status', { headers: headers(second, token) })).json();
  assert.equal(status.upgrade.previousVersion, '0.1.0');

  await stage(second, token, await makeRelease('0.3.0', true));
  const restored = await nextDaemon('0.2.0');
  assert.notEqual(restored.instanceId, second.instanceId);
  const health = await (await fetch(restored.url + '/health')).json();
  assert.equal(health.daemonVersion, '0.2.0');
  assert.equal(path.basename(await fs.realpath(currentLink)), '0.2.0');
  assert.equal(JSON.parse(await fs.readFile(recordFile, 'utf8')).pendingCommitVersion, null);
  assert.equal(stderr.match(/Error \[ERR_MODULE_NOT_FOUND\]/g)?.length, 2);

  console.log(JSON.stringify({ ok: true, platform: process.platform, arch: process.arch,
    serviceUnit: installed.spec.serviceName, upgraded: '0.1.0 -> 0.2.0', rolledBackTo: '0.2.0' }));
} catch (error) {
  console.error(stderr);
  throw error;
} finally {
  await lines?.return();
  if (supervisor?.pid && supervisor.exitCode === null && supervisor.signalCode === null) {
    const exited = once(supervisor, 'close', { signal: AbortSignal.timeout(10_000) });
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/pid', String(supervisor.pid), '/t', '/f'], { windowsHide: true });
    } else {
      supervisor.kill();
    }
    await exited;
  }
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
