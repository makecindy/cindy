/**
 * Zero-dependency cross-platform E2E verifier for the standalone bundled `daemon.mjs`.
 * Runs with ONLY `node` (no `node_modules`, no `tsx`, no Electron) on macOS, Linux, and Windows.
 *
 * Verifies:
 *   1. `daemon.mjs version` & `daemon.mjs print-service` (OS-native LaunchAgent/systemd/ScheduledTask).
 *   2. `daemon.mjs install-service --no-register` initial SHA-256 versioned install (`0.1.0`)
 *      and POSIX symlink / Windows NTFS directory junction creation (`current -> versions/0.1.0`).
 *   3. Launching `current/daemon.mjs start` THROUGH the symlink/junction, HTTP `/health` (200),
 *      unauthenticated `/api/status` (401), authenticated `/api/status` (200).
 *   4. Staging `0.2.0` via authenticated `POST /api/upgrade/stage` -> atomic `current` swap
 *      (`0.1.0 -> 0.2.0`), clean exit 0, and relaunching `current/daemon.mjs` on `0.2.0` with
 *      `previousVersion === '0.1.0'`.
 *   5. Activating a broken `0.3.0` (exits 42 on startup) -> `check-rollback` automatically
 *      restores `current` back to `0.2.0` and `current/daemon.mjs` boots healthy on `0.2.0`.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const daemonBundle = path.resolve(process.argv[2] || 'daemon.mjs');
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-xplat-daemon-'));
const daemonRoot = path.join(tmpRoot, 'daemon-root');
const currentLink = path.join(daemonRoot, 'current');
const stateDir = path.join(daemonRoot, 'state');

async function computeDirSha256(dirPath) {
  const absRoot = path.resolve(dirPath);
  const files = [];
  async function walk(cur) {
    const dirents = await fs.readdir(cur, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      const full = path.join(cur, d.name);
      if (d.isDirectory()) await walk(full);
      else if (d.isFile()) files.push(full);
    }
  }
  await walk(absRoot);
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const rel = path.relative(absRoot, file).split(path.sep).join('/');
    hash.update(`F:${rel}\0`);
    const bytes = await fs.readFile(file);
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\n');
  }
  return hash.digest('hex');
}

async function makeRelease(version, broken = false) {
  const dir = path.join(tmpRoot, `rel-${version}`);
  await fs.mkdir(dir, { recursive: true });
  if (broken) {
    await fs.writeFile(
      path.join(dir, 'daemon.mjs'),
      `process.stderr.write('broken-${version}\\n'); process.exit(42);\n`,
      'utf8',
    );
  } else {
    await fs.copyFile(daemonBundle, path.join(dir, 'daemon.mjs'));
  }
  await fs.writeFile(path.join(dir, 'version.txt'), `${version}\n`, 'utf8');
  return { dir, sha256: await computeDirSha256(dir) };
}

async function startCurrentDaemon(version) {
  const entry = path.join(currentLink, 'daemon.mjs');
  const child = spawn(
    process.execPath,
    [entry, 'start', '--root', daemonRoot, '--version', version, '--synthetic'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });
  const rl = readline.createInterface({ input: child.stdout });
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`daemon ${version} startup timeout; stderr=${stderr}`)),
      15_000,
    );
    rl.on('line', (line) => {
      try {
        const parsed = JSON.parse(line);
        if (parsed.event === 'started' && parsed.endpoint) {
          clearTimeout(timer);
          resolve(parsed.endpoint);
        }
      } catch {
        /* ignore */
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`daemon ${version} exited early (${code}); stderr=${stderr}`));
    });
  });
  return { child, endpoint, rl, getStderr: () => stderr };
}

function waitExit(proc, label, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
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
}

try {
  // 1. Version & platform service spec
  const verOut = JSON.parse(
    execFileSync(process.execPath, [daemonBundle, 'version'], { encoding: 'utf8' }),
  );
  assert.equal(verOut.name, 'cindy-remote-daemon');

  const svcSpec = JSON.parse(
    execFileSync(process.execPath, [daemonBundle, 'print-service', '--root', daemonRoot], {
      encoding: 'utf8',
    }),
  );
  assert.equal(svcSpec.platform, process.platform);
  assert.ok(svcSpec.unitPath.length > 0);

  // 2. Install v0.1.0 via CLI (creates POSIX symlink or Windows NTFS junction!)
  const rel1 = await makeRelease('0.1.0');
  const installOut = JSON.parse(
    execFileSync(
      process.execPath,
      [
        daemonBundle,
        'install-service',
        '--root',
        daemonRoot,
        '--version',
        '0.1.0',
        '--source',
        rel1.dir,
        '--sha256',
        rel1.sha256,
        '--no-register',
      ],
      { encoding: 'utf8', env: { ...process.env, HOME: tmpRoot, USERPROFILE: tmpRoot } },
    ),
  );
  assert.equal(installOut.installedVersion, '0.1.0');

  // 3. Boot v0.1.0 through `current/daemon.mjs` symlink/junction
  const proc1 = await startCurrentDaemon('0.1.0');
  const token = (await fs.readFile(path.join(stateDir, 'daemon-api-token'), 'utf8')).trim();

  const health1 = await fetch(`${proc1.endpoint.url}/health`);
  assert.equal(health1.status, 200);
  const unauth1 = await fetch(`${proc1.endpoint.url}/api/status`);
  assert.equal(unauth1.status, 401);
  const auth1 = await fetch(`${proc1.endpoint.url}/api/status`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-cindy-daemon-instance': proc1.endpoint.instanceId,
    },
  });
  assert.equal(auth1.status, 200);
  const status1 = await auth1.json();
  assert.equal(status1.daemonVersion, '0.1.0');

  // 4. Live idle upgrade 0.1.0 -> 0.2.0 via HTTP API
  const rel2 = await makeRelease('0.2.0');
  const exit1P = waitExit(proc1, 'v0.1.0');
  const stage2 = await fetch(`${proc1.endpoint.url}/api/upgrade/stage`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-cindy-daemon-instance': proc1.endpoint.instanceId,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ version: '0.2.0', sourceDir: rel2.dir, sha256: rel2.sha256 }),
  });
  assert.equal(stage2.status, 200);
  const exit1Code = await exit1P;
  proc1.rl.close();
  assert.equal(exit1Code, 0);

  // Relaunch `current/daemon.mjs` -> now running 0.2.0 with previousVersion 0.1.0!
  const proc2 = await startCurrentDaemon('0.2.0');
  const status2 = await (
    await fetch(`${proc2.endpoint.url}/api/status`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-cindy-daemon-instance': proc2.endpoint.instanceId,
      },
    })
  ).json();
  assert.equal(status2.daemonVersion, '0.2.0');
  assert.equal(status2.upgrade.previousVersion, '0.1.0');

  // 5. Stage broken v0.3.0 -> flips `current` to broken 0.3.0 -> crashes (42) -> automatic rollback to 0.2.0!
  const rel3 = await makeRelease('0.3.0', true);
  const exit2P = waitExit(proc2, 'v0.2.0');
  const stage3 = await fetch(`${proc2.endpoint.url}/api/upgrade/stage`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-cindy-daemon-instance': proc2.endpoint.instanceId,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ version: '0.3.0', sourceDir: rel3.dir, sha256: rel3.sha256 }),
  });
  assert.equal(stage3.status, 200);
  assert.equal(await exit2P, 0);
  proc2.rl.close();

  // Verify broken v0.3.0 actually fails with exit code 42 when launched via `current/daemon.mjs`!
  const brokenExit = await new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(currentLink, 'daemon.mjs'), 'start'], {
      stdio: 'ignore',
    });
    c.once('exit', (code) => resolve(code));
  });
  assert.equal(brokenExit, 42);

  // Watchdog rollback check restores `current -> versions/0.2.0` after 2 failed startup attempts!
  const rb1 = JSON.parse(
    execFileSync(
      process.execPath,
      [daemonBundle, 'check-rollback', '--root', daemonRoot, '--max-attempts', '2'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(rb1.rolledBack, false);
  const rb2 = JSON.parse(
    execFileSync(
      process.execPath,
      [daemonBundle, 'check-rollback', '--root', daemonRoot, '--max-attempts', '2'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(rb2.rolledBack, false);
  const rb3 = JSON.parse(
    execFileSync(
      process.execPath,
      [daemonBundle, 'check-rollback', '--root', daemonRoot, '--max-attempts', '2'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(rb3.rolledBack, true);
  assert.equal(rb3.restoredVersion, '0.2.0');

  // Verify restored `current/daemon.mjs` boots cleanly back on v0.2.0!
  const procRestored = await startCurrentDaemon('0.2.0');
  const restoredHealth = await (await fetch(`${procRestored.endpoint.url}/health`)).json();
  assert.equal(restoredHealth.ok, true);
  assert.equal(restoredHealth.daemonVersion, '0.2.0');
  procRestored.child.kill();
  await waitExit(procRestored, 'v0.2.0-restored');
  procRestored.rl.close();

  console.log(
    JSON.stringify({
      ok: true,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      serviceUnit: svcSpec.serviceName,
      upgraded: '0.1.0 -> 0.2.0',
      brokenExitCode: brokenExit,
      rolledBackTo: rb3.restoredVersion,
    }),
  );
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
