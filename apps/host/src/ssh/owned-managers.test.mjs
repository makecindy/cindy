import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ccManagerProcessScript } from './owned-managers.ts';

const run = promisify(execFile);

async function remoteHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'owned-cc-manager-'));
  const dir = path.join(home, '.xdt-server', 'v1', 'cc-manager');
  await mkdir(dir, { recursive: true });
  const children = [];
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(home, { recursive: true, force: true });
  });
  return {
    async daemon(args, { ignoreTerm }) {
      const child = spawn(process.execPath, ['-e', `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}setInterval(() => {}, 1000);process.stdout.write('ready')`, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
      children.push(child);
      await new Promise(resolve => child.stdout.once('data', resolve));
      await writeFile(path.join(dir, 'cc-mgr.pid'), String(child.pid));
      return child;
    },
    managerArgs: [path.join(dir, 'cc-mgr.mjs'), '--socket', path.join(dir, 'cc-mgr.sock')],
    exec: (stop, env = {}) => run('bash', ['-c', ccManagerProcessScript(stop)], { env: { ...process.env, HOME: home, ...env }, timeout: 15_000 }),
    async psReusedAfter(calls) {
      const bin = path.join(home, 'bin');
      await mkdir(bin);
      const shim = path.join(bin, 'ps');
      await writeFile(shim, `#!/bin/bash\nn=$(cat "$HOME/ps-calls" 2>/dev/null || echo 0)\necho $((n + 1)) > "$HOME/ps-calls"\n[ "$n" -lt ${calls} ] && exec "$REAL_PS" "$@"\necho /usr/sbin/foreign-service\n`);
      await chmod(shim, 0o755);
      return { PATH: `${bin}${path.delimiter}${process.env.PATH}`, REAL_PS: execFileSync('sh', ['-c', 'command -v ps'], { encoding: 'utf8' }).trim() };
    },
  };
}

const posix = { skip: process.platform === 'win32', timeout: 20_000 };
const alive = child => child.exitCode === null && child.signalCode === null;

test('CC manager stop leaves a reused foreign PID running and lets the upgrade continue', posix, async t => {
  const home = await remoteHome(t);
  const foreign = await home.daemon([], { ignoreTerm: false });

  const stop = await home.exec(true);
  const probe = await home.exec(false);

  assert.equal(stop.stdout, '');
  assert.equal(probe.stdout.trim(), '');
  assert.equal(alive(foreign), true);
});

test('CC manager stop escalates to SIGKILL when the daemon ignores SIGTERM', posix, async t => {
  const home = await remoteHome(t);
  const daemon = await home.daemon(home.managerArgs, { ignoreTerm: true });
  assert.equal((await home.exec(false)).stdout.trim(), 'ALIVE');

  const exited = new Promise(resolve => daemon.once('exit', (_code, signal) => resolve(signal)));
  await home.exec(true);

  assert.equal(await exited, 'SIGKILL');
});

test('CC manager stop never sends SIGKILL once the PID belongs to another process', posix, async t => {
  const home = await remoteHome(t);
  const daemon = await home.daemon(home.managerArgs, { ignoreTerm: true });

  const stop = await home.exec(true, await home.psReusedAfter(2));

  assert.equal(stop.stdout, '');
  assert.equal(alive(daemon), true);
});
