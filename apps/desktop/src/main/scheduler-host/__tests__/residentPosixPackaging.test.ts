import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build as bundle } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { spawnResidentProcess } from '../resident-process';

const build = fileURLToPath(new URL('../../../../native/posix-resident-owner/build.mjs', import.meta.url));
const source = fileURLToPath(new URL('../../../../native/posix-resident-owner/main.c', import.meta.url));
const forge = fileURLToPath(new URL('../../../../forge.config.ts', import.meta.url));
const hostBuild = fileURLToPath(new URL('../../../../../host/scripts/build.mjs', import.meta.url));
const hostLayout = fileURLToPath(new URL('../../../../../host/src/runtime-layout.mjs', import.meta.url));

describe.skipIf(process.platform === 'win32')('POSIX resident owner packaging', () => {
  it('runs the staged helper with an unrelated working directory', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'cindy-resident-package-')));
    try {
      const unpacked = join(root, 'unpacked');
      const executable = join(unpacked, 'resources', 'tools', 'posix-resident-owner', 'cindy-resident-owner');
      const cwd = join(root, 'other');
      await mkdir(cwd);
      await mkdir(join(unpacked, 'bin'), { recursive: true });
      await bundle({ entryPoints: [hostLayout], outfile: join(unpacked, 'bin', 'runtime-layout.mjs'), platform: 'node', format: 'esm',
        define: { __CINDY_HOST_RELEASE__: JSON.stringify({ platform: process.platform, arch: process.arch, modules: process.versions.modules, version: 'test' }) } });
      const layoutUrl = pathToFileURL(join(unpacked, 'bin', 'runtime-layout.mjs')).href;
      const resolved = execFileSync(process.execPath, ['--input-type=module', '-e',
        `import { hostRuntimeLayout } from ${JSON.stringify(layoutUrl)}; process.stdout.write(hostRuntimeLayout().posixResidentOwner);`], { cwd, encoding: 'utf8' });
      expect(resolved).toBe(executable);
      execFileSync(process.execPath, [build, executable]);
      const owned = spawnResidentProcess('printf "%s" "$PWD"; kill -TERM $$', cwd, process.env, undefined, executable);
      let output = '';
      owned.child.stdout!.on('data', chunk => { output += chunk; });
      const exit = new Promise<[number | null, NodeJS.Signals | null]>(resolve => owned.child.once('exit', (code, signal) => resolve([code, signal])));
      const close = new Promise<void>(resolve => owned.child.once('close', () => resolve()));
      expect(await exit).toEqual([null, 'SIGTERM']);
      await close;
      expect(output).toBe(cwd);
      expect(await new Promise(resolve => owned.terminate(resolve))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it.skipIf(process.platform !== 'linux')('does not execute a paused pre-handshake child after its owner dies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cindy-resident-race-'));
    const executable = join(root, 'owner');
    const marker = join(root, 'executed');
    let childPid = 0;
    const owner = (() => {
      execFileSync('cc', ['-std=c99', '-DCINDY_RESIDENT_TEST_PAUSE', source, '-o', executable]);
      return spawn(executable, [`printf executed > '${marker}'`], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    })();
    try {
      const until = Date.now() + 5000;
      while (!childPid && Date.now() < until) {
        const pids = (await readFile(`/proc/${owner.pid}/task/${owner.pid}/children`, 'utf8')).trim().split(/\s+/).map(Number);
        for (const pid of pids.filter(Boolean)) {
          const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
          if (/^\d+ \(.*\) T /.test(stat)) childPid = pid;
        }
        // real-wait: Poll kernel process state until the child is stopped.
        if (!childPid) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(childPid).toBeGreaterThan(0);
      const exited = new Promise<void>(resolve => owner.once('exit', () => resolve()));
      process.kill(owner.pid!, 'SIGKILL');
      await exited;
      process.kill(childPid, 'SIGCONT');
      // real-wait: Give the resumed real child time to violate the no-execution assertion.
      await new Promise(resolve => setTimeout(resolve, 300));
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (childPid) { try { process.kill(childPid, 'SIGKILL'); } catch {} }
      if (owner.pid) { try { process.kill(owner.pid, 'SIGKILL'); } catch {} }
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it('rejects absent or relative owner paths without falling back', async () => {
    expect(() => spawnResidentProcess('exit 0', undefined, process.env)).toThrow(/owner path/);
    expect(() => spawnResidentProcess('exit 0', undefined, process.env, undefined, 'node')).toThrow(/owner path/);
    const owned = spawnResidentProcess('exit 0', undefined, process.env, undefined, join(tmpdir(), 'missing-cindy-resident-owner'));
    const error = await new Promise<NodeJS.ErrnoException>(resolve => owned.child.on('error', resolve));
    expect(error.code).toBe('ENOENT');
  });

  it('stages the same resource location in Desktop and Host', async () => {
    expect(await readFile(forge, 'utf8')).toContain('resources/tools/posix-resident-owner/cindy-resident-owner');
    expect(await readFile(hostBuild, 'utf8')).toContain('tools/posix-resident-owner/cindy-resident-owner');
    expect(await readFile(hostLayout, 'utf8')).toContain("resource('tools', 'posix-resident-owner', 'cindy-resident-owner')");
  });
});
