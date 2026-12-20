import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnResidentProcess as spawnWithOwner } from '../resident-process';
import { ownChildProcess, type ObservedProcess } from '../../utils/process-observation';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const fixture = fileURLToPath(new URL('./fixtures/posix-resident-host.mjs', import.meta.url));
const ownerPath = fileURLToPath(new URL(`../../../../native/posix-resident-owner/dist/${process.platform}-${process.arch}/cindy-resident-owner`, import.meta.url));
const spawnResidentProcess = (command: string, cwd: string | undefined, env: NodeJS.ProcessEnv) =>
  spawnWithOwner(command, cwd, env, undefined, ownerPath);

function processEvent(child: ObservedProcess, event: 'exit' | 'close'): Promise<[number | null, NodeJS.Signals | null]> {
  return new Promise(resolve => child.once(event, (code, signal) => resolve([code, signal])));
}

async function dead(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return /^\d+ \(.*\) Z /.test(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}

async function waitDead(pids: number[]): Promise<void> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if ((await Promise.all(pids.map(dead))).every(Boolean)) return;
    // real-wait: Poll kernel process state until the monitored processes exit.
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Processes still running: ${pids.join(', ')}`);
}

describe.skipIf(process.platform !== 'linux')('POSIX resident monitor', () => {
  beforeAll(() => { execFileSync(process.execPath, [fileURLToPath(new URL('../../../../native/posix-resident-owner/build.mjs', import.meta.url))]); });
  it.each([
    { allowed: false, deadline: null },
    { allowed: true, deadline: 1 },
  ])('does not execute a script when native startup authorization is denied or expired: %o', async admission => {
    const authorize = vi.fn(() => admission);
    const owned = spawnWithOwner('echo should-not-run', undefined, process.env, undefined, ownerPath, authorize);
    let output = '';
    owned.child.stdout!.on('data', chunk => { output += String(chunk); });
    await processEvent(owned.child, 'close');
    expect(authorize).toHaveBeenCalledOnce();
    expect(output).toBe('');
    expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
  }, 10000);
  it('does not execute after the authorized child is delayed beyond its deadline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resident-deadline-'));
    const executable = join(root, 'owner');
    const marker = join(root, 'executed');
    const source = fileURLToPath(new URL('../../../../native/posix-resident-owner/main.c', import.meta.url));
    execFileSync('cc', ['-std=c99', '-DCINDY_RESIDENT_TEST_PAUSE_AFTER_AUTH', source, '-o', executable]);
    const deadline = Date.now() + 1200;
    const owned = spawnWithOwner(`printf executed > '${marker}'`, undefined, process.env, undefined, executable, () => ({ allowed: true, deadline }));
    let stopped = 0;
    try {
      await expect.poll(async () => {
        const children = (await readFile(`/proc/${owned.child.pid}/task/${owned.child.pid}/children`, 'utf8')).trim().split(/\s+/).map(Number);
        for (const pid of children.filter(Boolean)) {
          const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
          if (/^\d+ \(.*\) T /.test(stat)) stopped = pid;
        }
        return stopped > 0;
      }, { timeout: 1000, interval: 20 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now() + 30)));
      const exited = processEvent(owned.child, 'exit');
      process.kill(stopped, 'SIGCONT');
      await exited;
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
    } finally {
      if (stopped) { try { process.kill(stopped, 'SIGKILL'); } catch {} }
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);
  it('preserves stdin, output and the normal script exit code', async () => {
    const code = `process.stdin.once('data', data => { process.stdout.write('out:' + data); process.stderr.write('err'); process.exitCode = 23; });`;
    const command = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${Buffer.from(code).toString('base64')}', 'base64').toString())"`;
    const owned = spawnResidentProcess(command, undefined, process.env);
    let stdout = '';
    let stderr = '';
    owned.child.stdout!.on('data', chunk => { stdout += chunk; });
    owned.child.stderr!.on('data', chunk => { stderr += chunk; });
    const exited = processEvent(owned.child, 'exit');
    const closed = processEvent(owned.child, 'close');
    owned.child.stdin!.end('hello');
    expect(await exited).toEqual([23, null]);
    await closed;
    expect(stdout).toBe('out:hello');
    expect(stderr).toBe('err');
    expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
  }, 15000);

  it.each([
    ['kill -TERM $$', null, 'SIGTERM'],
    ['exit 143', 143, null],
  ] as const)('preserves exit identity for %s without monitor stderr', async (command, code, signal) => {
    const owned = spawnResidentProcess(command, undefined, process.env);
    let stderr = '';
    owned.child.stderr!.on('data', chunk => { stderr += chunk; });
    const exited = processEvent(owned.child, 'exit');
    const closed = processEvent(owned.child, 'close');
    expect.soft(await exited).toEqual([code, signal]);
    await closed;
    expect(stderr).toBe('');
    expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
  }, 10000);

  it('stops the script even if the control watcher is killed', async () => {
    const owned = spawnResidentProcess('echo $$; exec sleep 60', undefined, process.env);
    const script = Number(await new Promise<string>(resolve => owned.child.stdout!.once('data', chunk => resolve(String(chunk)))));
    const leader = owned.child.pid!;
    const children = (await readFile(`/proc/${leader}/task/${leader}/children`, 'utf8')).trim().split(/\s+/).map(Number);
    const watcher = children.find(pid => pid !== script);
    expect(watcher).toBeDefined();
    try {
      process.kill(watcher!, 'SIGKILL');
      const confirmed = new Promise<boolean>(resolve => owned.terminate(resolve));
      // real-wait: Bound the wait for actual termination after killing the watcher.
      expect(await Promise.race([confirmed, new Promise(resolve => setTimeout(() => resolve(false), 3000))])).toBe(true);
      expect(await dead(script)).toBe(true);
    } finally {
      try { process.kill(script, 'SIGKILL'); } catch {}
      try { process.kill(leader, 'SIGKILL'); } catch {}
    }
  }, 10000);

  it('can start another group after each confirmed manual stop', async () => {
    const code = `process.stdout.write('ready\\n'); setInterval(() => {}, 1000);`;
    const command = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${Buffer.from(code).toString('base64')}', 'base64').toString())"`;
    for (let generation = 0; generation < 3; generation++) {
      const owned = spawnResidentProcess(command, undefined, process.env);
      await new Promise<void>(resolve => owned.child.stdout!.once('data', () => resolve()));
      const exited = processEvent(owned.child, 'exit');
      expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
      expect(await exited).toEqual([null, 'SIGKILL']);
    }
  }, 15000);

  it('confirms a late group disappearance after an expired wait and retry', async () => {
    const code = `process.stdout.write('ready\\n'); setInterval(() => {}, 1000);`;
    const command = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${Buffer.from(code).toString('base64')}', 'base64').toString())"`;
    const owned = spawnResidentProcess(command, undefined, process.env);
    const owner = ownChildProcess(owned.child, { terminate: owned.terminate, requireTreeConfirmation: true });
    await new Promise<void>(resolve => owned.child.stdout!.once('data', () => resolve()));
    const actualKill = process.kill.bind(process);
    const group = -owned.child.pid!;
    const until = Date.now() + 2_400;
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === group && signal === 0 && Date.now() < until) return true;
      return actualKill(pid, signal);
    });
    try {
      expect(await owner.terminate(2_100)).toBe(false);
      expect(owner.treeConfirmed).toBe(false);
      expect(await owner.terminate(3_000)).toBe(true);
      expect(await owner.waitForRelease(1_000)).toBe(true);
      expect(probe.mock.calls.filter(([pid]) => pid === group).every(([, signal]) => signal === 0)).toBe(true);
    } finally {
      probe.mockRestore();
      owner.cleanupStreams();
    }
  }, 12000);

  it('cleans the group after the monitor leader is killed', async () => {
    const code = `process.stdout.write(String(process.pid) + '\\n'); setInterval(() => {}, 1000);`;
    const command = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${Buffer.from(code).toString('base64')}', 'base64').toString())"`;
    const owned = spawnResidentProcess(command, undefined, process.env);
    const scriptPid = Number(await new Promise<string>(resolve => owned.child.stdout!.once('data', chunk => resolve(String(chunk)))));
    const exited = processEvent(owned.child, 'exit');
    process.kill(owned.child.pid!, 'SIGKILL');
    expect(await exited).toEqual([null, 'SIGKILL']);
    expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
    await waitDead([scriptPid]);
  }, 15000);

  it('does not include a descendant that starts a new process group', async () => {
    const code = `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); process.stdout.write(String(child.pid) + '\\n'); setInterval(() => {}, 1000);`;
    const command = `${JSON.stringify(process.execPath)} -e "eval(Buffer.from('${Buffer.from(code).toString('base64')}', 'base64').toString())"`;
    const owned = spawnResidentProcess(command, undefined, process.env);
    const escaped = Number(await new Promise<string>(resolve => owned.child.stdout!.once('data', chunk => resolve(String(chunk)))));
    try {
      expect(await new Promise<boolean>(resolve => owned.terminate(resolve))).toBe(true);
      expect(await dead(escaped)).toBe(false);
    } finally {
      process.kill(escaped, 'SIGKILL');
      await waitDead([escaped]);
    }
  }, 15000);

  it.each(['crash', 'terminate'])('kills the group on host %s', async mode => {
    const host = spawn(process.execPath, ['--import', 'tsx', fixture, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    host.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
    const pids = await new Promise<{ pid: number; child: number }>((resolve, reject) => {
      // real-wait: Bound the wait for startup output from the real host process.
      const timer = setTimeout(() => reject(new Error(`fixture timed out: ${errors}`)), 10000);
      host.stdout.setEncoding('utf8').on('data', chunk => {
        output += chunk;
        const line = output.split('\n')[0];
        if (!output.includes('\n')) return;
        try { clearTimeout(timer); resolve(JSON.parse(line)); } catch (error) { reject(error); }
      });
      host.once('exit', () => { clearTimeout(timer); reject(new Error(`fixture exited: ${errors}`)); });
    });
    try {
      if (mode === 'crash') host.kill('SIGKILL');
      else {
        const deadline = Date.now() + 5000;
        // real-wait: Poll output from the separate host process until release completes.
        while (!output.includes('release:true') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
        expect(output).toContain('release:true');
      }
      await waitDead([pids.pid, pids.child]);
    } finally {
      host.kill('SIGKILL');
    }
  }, 20000);
});
