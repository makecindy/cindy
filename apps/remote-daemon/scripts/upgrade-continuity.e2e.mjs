import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openDaemonApi } from '../src/bridgeClient.ts';
import { computeDirectorySha256, VersionedDaemonStore } from '../src/upgrade/versionedStore.ts';
import { buildRemoteDaemonPaths } from '../src/paths.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const bundledDaemon = path.resolve(here, '../dist/daemon.mjs');

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-upgrade-e2e-'));
const daemonRoot = path.join(tmpRoot, 'remote-daemon');
const paths = buildRemoteDaemonPaths(daemonRoot);
const store = new VersionedDaemonStore(daemonRoot);

async function createDaemonRelease(version, broken = false) {
  const dir = path.join(tmpRoot, `release-${version}`);
  await fs.mkdir(dir, { recursive: true });
  if (broken) {
    await fs.writeFile(
      path.join(dir, 'daemon.mjs'),
      `process.stderr.write('simulated crash in v${version}\\n'); process.exit(42);\n`,
      'utf8',
    );
  } else {
    await fs.copyFile(bundledDaemon, path.join(dir, 'daemon.mjs'));
  }
  await fs.writeFile(path.join(dir, 'version.txt'), `${version}\n`, 'utf8');
  const sha256 = await computeDirectorySha256(dir);
  return { dir, sha256 };
}

async function spawnCurrentDaemon(version) {
  const entry = path.join(paths.currentLink, 'daemon.mjs');
  const child = spawn(process.execPath, [entry, 'start', '--root', daemonRoot, '--version', version, '--synthetic'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });
  const rl = readline.createInterface({ input: child.stdout });
  const started = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`daemon ${version} startup timeout; stderr=${stderrBuf}`)),
      10_000,
    );
    rl.on('line', (line) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed.event === 'started' && parsed.endpoint) {
          clearTimeout(timer);
          resolve(parsed.endpoint);
        }
      } catch {
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`daemon ${version} exited early with code ${code}; stderr=${stderrBuf}`));
    });
  });
  return { child, endpoint: started, rl, getStderr: () => stderrBuf };
}

try {
  await store.ensureLayout();

  const rel1 = await createDaemonRelease('0.1.0');
  await store.stageVersion({
    version: '0.1.0',
    sourceDir: rel1.dir,
    expectedSha256: rel1.sha256,
    runningVersion: '0.0.1',
  });
  await store.activateStagedVersion('0.0.1');
  await store.commitRunningVersion('0.1.0');

  const proc1 = await spawnCurrentDaemon('0.1.0');
  const api1 = await openDaemonApi(daemonRoot);
  const status1 = await api1.request('/api/status');
  assert.equal(status1.status, 200);
  assert.equal(status1.body.daemonVersion, '0.1.0');

  const waitExit = (proc, label, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      if (proc.child.exitCode !== null) return resolve(proc.child.exitCode);
      const t = setTimeout(
        () => reject(new Error(`${label} exit timeout; stderr=${proc.getStderr()}`)),
        timeoutMs,
      );
      proc.child.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });

  const rel2 = await createDaemonRelease('0.2.0');
  const exit1Promise = waitExit(proc1, 'v0.1.0');
  const stageRes = await api1.request('/api/upgrade/stage', {
    method: 'POST',
    body: { version: '0.2.0', sourceDir: rel2.dir, sha256: rel2.sha256 },
  });
  assert.equal(stageRes.status, 200, `stage failed: ${stageRes.status} ${JSON.stringify(stageRes.body)}`);
  const exit1Code = await exit1Promise;
  proc1.rl.close();
  assert.equal(exit1Code, 0, 'v0.1.0 must exit cleanly (0) to hand off to supervisor');
  assert.equal(await store.readActiveVersion(), '0.2.0');

  const proc2 = await spawnCurrentDaemon('0.2.0');
  const api2 = await openDaemonApi(daemonRoot);
  const { body: status2 } = await api2.request('/api/status');
  api2.close();
  assert.equal(status2.daemonVersion, '0.2.0');
  assert.equal(status2.upgrade.previousVersion, '0.1.0');

  const exit2Promise = waitExit(proc2, 'v0.2.0');
  proc2.child.kill('SIGTERM');
  await exit2Promise;
  proc2.rl.close();

  const rel3 = await createDaemonRelease('0.3.0', true);
  await store.stageVersion({
    version: '0.3.0',
    sourceDir: rel3.dir,
    expectedSha256: rel3.sha256,
    runningVersion: '0.2.0',
  });
  await store.activateStagedVersion('0.2.0');
  assert.equal(await store.readActiveVersion(), '0.3.0');

  const attempt1 = await store.evaluateStartupRollback({ maxAttempts: 2 });
  assert.equal(attempt1.rolledBack, false);
  const attempt2 = await store.evaluateStartupRollback({ maxAttempts: 2 });
  assert.equal(attempt2.rolledBack, false);
  const attempt3 = await store.evaluateStartupRollback({ maxAttempts: 2 });
  assert.equal(attempt3.rolledBack, true);
  assert.equal(attempt3.restoredVersion, '0.2.0');
  assert.equal(await store.readActiveVersion(), '0.2.0');

  const procRestored = await spawnCurrentDaemon('0.2.0');
  const restoredHealth = await (await fetch(`${procRestored.endpoint.url}/health`)).json();
  assert.equal(restoredHealth.ok, true);
  assert.equal(restoredHealth.daemonVersion, '0.2.0');

  const exitRestored = waitExit(procRestored, 'v0.2.0-restored');
  procRestored.child.kill('SIGTERM');
  await exitRestored;
  procRestored.rl.close();

  console.log(
    JSON.stringify({
      ok: true,
      upgraded: '0.1.0 -> 0.2.0',
      rolledBackBroken: '0.3.0 -> 0.2.0',
    }),
  );
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
