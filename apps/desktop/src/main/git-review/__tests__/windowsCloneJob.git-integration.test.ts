import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runGit } from '../gitRunner';

it.each(['index-pack', 'unpack-objects'])(
  'ends the owned %s and leaves an independent pack reader alive',
  async (command) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cindy clone job '));
    const controller = new AbortController();
    const packArgs = command === 'index-pack' ? [command, '--stdin'] : [command];
    execFileSync('git', ['init', '-q', directory]);
    const outsider = spawn('git', packArgs, { cwd: directory, stdio: ['pipe', 'ignore', 'ignore'] });
    const outsiderClosed = once(outsider, 'close');
    outsider.stdin.write('PACK');
    let run: Promise<unknown> | undefined;
    try {
      const fixture = path.join(directory, 'fixture.cjs');
      await writeFile(fixture, `
        const { spawn } = require('node:child_process');
        const { writeFileSync } = require('node:fs');
        const git = spawn('git', JSON.parse(process.env.PACK_ARGS), { stdio: ['pipe', 'ignore', 'ignore'] });
        git.once('spawn', () => git.stdin.write('PACK', () => writeFileSync('pack.pid', String(git.pid))));
        setTimeout(() => git.stdin.end(), 30000).unref();
      `);
      const request = runGit(['-c', 'alias.pack-fixture=!"$FIXTURE_NODE" fixture.cjs', 'pack-fixture'], {
        cwd: directory, killProcessGroup: true, cloneIdleTimeoutMs: 30_000, signal: controller.signal,
        extraEnv: { FIXTURE_NODE: process.execPath.replaceAll('\\', '/'), PACK_ARGS: JSON.stringify(packArgs) },
      });
      run = request.catch(() => {});
      const pid = await vi.waitFor(async () => {
        const value = Number(await readFile(path.join(directory, 'pack.pid'), 'utf8'));
        expect(value).toBeGreaterThan(0);
        process.kill(value, 0);
        return value;
      }, { timeout: 20_000 });
      controller.abort();
      await expect(request).rejects.toMatchObject({ cloneCleanupUnconfirmed: false });
      const expectExited = () => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      if (process.platform === 'win32') expectExited();
      else await vi.waitFor(expectExited);
      expect(outsider.exitCode).toBeNull();
      expect(() => process.kill(outsider.pid!, 0)).not.toThrow();
    } finally {
      controller.abort();
      outsider.stdin.end();
      await Promise.all([outsiderClosed, run]);
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it('completes a local clone into a Unicode directory containing spaces', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy clone success '));
  try {
    const source = path.join(root, 'source');
    const destination = path.join(root, '导入 repo');
    execFileSync('git', ['init', '--bare', '-q', source]);
    await expect(runGit(['clone', '--progress', '--', source, destination], {
      killProcessGroup: true, cloneIdleTimeoutMs: 30_000,
    })).resolves.toMatchObject({ exitCode: 0 });
    expect(execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: destination, encoding: 'utf8' }).trim()).toBe('true');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reports a confirmed Git failure when the local clone source is absent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy missing clone '));
  try {
    await expect(runGit(['clone', '--', path.join(root, 'missing'), path.join(root, 'destination')], {
      killProcessGroup: true, cloneIdleTimeoutMs: 30_000,
    })).rejects.toMatchObject({
      name: 'GitRunError', exitCode: process.platform === 'win32' ? 1 : 128, cloneCleanupUnconfirmed: undefined,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'win32')('reaps the blocked pack reader after Git exits first', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'cindy exited git '));
  try {
    execFileSync('git', ['init', '-q', cwd]);
    await writeFile(path.join(cwd, 'reader.cjs'), `
      const { spawn } = require('node:child_process');
      const git = spawn('git', ['index-pack', '--stdin'], { stdio: ['pipe', 'ignore', 'ignore'] });
      git.once('spawn', () => git.stdin.write('PACK', () => process.send(git.pid)));
      setTimeout(() => {
        require('node:fs').writeFileSync('reader-watchdog', 'expired');
        git.stdin.end();
      }, 15000).unref();
    `);
    await writeFile(path.join(cwd, 'parent.cjs'), `
      const { fork } = require('node:child_process');
      const child = fork('reader.cjs', [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.once('message', pid => {
        process.kill(pid, 0);
        require('node:fs').writeFileSync('pack.pid', String(pid));
        child.disconnect();
        child.unref();
      });
    `);
    const result = await runGit(['-c', 'alias.orphan=!"$FIXTURE_NODE" parent.cjs', 'orphan'], {
      cwd, killProcessGroup: true, cloneIdleTimeoutMs: 30_000,
      extraEnv: { FIXTURE_NODE: process.execPath.replaceAll('\\', '/') },
    });
    expect(result.exitCode).toBe(0);
    await expect(readFile(path.join(cwd, 'reader-watchdog'))).rejects.toMatchObject({ code: 'ENOENT' });
    const pid = Number(await readFile(path.join(cwd, 'pack.pid'), 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
