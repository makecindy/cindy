import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runGit } from '../gitRunner';
import { WINDOWS_CLONE_GIT_MISSING } from '../windowsCloneJob';

it.skipIf(process.platform !== 'win32')('reports a verified missing Git executable in the Windows clone job', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cindy clone without git '));
  try {
    await expect(runGit(['clone'], {
      cwd: directory,
      extraEnv: { PATH: directory },
      killProcessGroup: true,
      cloneIdleTimeoutMs: 30_000,
    })).rejects.toMatchObject({
      exitCode: WINDOWS_CLONE_GIT_MISSING,
      gitMissing: true,
      cloneCleanupUnconfirmed: undefined,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 40_000);

it.skipIf(process.platform !== 'win32').each(['progress', 'stall'] as const)(
  'supervises a slow smart HTTP clone with %s',
  async (mode) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cindy slow clone '));
    const source = path.join(root, 'source');
    const destination = path.join(root, 'checkout');
    const git = (args: string[], input?: Buffer) => execFileSync('git', ['-c', 'core.hooksPath=', ...args], {
      cwd: source, input, maxBuffer: 2 * 1024 * 1024,
    });
    let packStarted = false;
    const server = createServer((request, response) => {
      if (request.method === 'GET') {
        response.setHeader('Content-Type', 'application/x-git-upload-pack-advertisement');
        response.write('001e# service=git-upload-pack\n0000');
        response.end(git(['upload-pack', '--stateless-rpc', '--advertise-refs', '.']));
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const pack = git(['upload-pack', '--stateless-rpc', '.'], Buffer.concat(chunks));
        response.setHeader('Content-Type', 'application/x-git-upload-pack-result');
        const step = 64 * 1024;
        let sent = step;
        response.write(pack.subarray(0, sent));
        packStarted = true;
        if (mode === 'stall') return;
        const timer = setInterval(() => {
          response.write(pack.subarray(sent, sent + step));
          sent += step;
          if (sent >= pack.length) response.end();
        }, 650);
        response.once('close', () => clearInterval(timer));
      });
    });
    try {
      execFileSync('git', ['init', '-q', source]);
      await Promise.all(Array.from({ length: 128 }, (_, i) => writeFile(path.join(source, String(i)), randomBytes(8192))));
      git(['add', '.']);
      git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture']);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP port');
      const url = `http://127.0.0.1:${address.port}/repo.git`;
      const cloneIdleTimeoutMs = 5_000;
      const started = Date.now();
      const clone = runGit(['-c', 'core.hooksPath=', '-c', 'http.proxy=', 'clone', '--progress', '--', url, destination], {
        killProcessGroup: true, cloneIdleTimeoutMs,
      });
      if (mode === 'stall') {
        await expect(clone).rejects.toMatchObject({ cloneStalled: true, cloneCleanupUnconfirmed: false });
        expect(packStarted).toBe(true);
      } else {
        await expect(clone).resolves.toMatchObject({ exitCode: 0 });
        expect(Date.now() - started).toBeGreaterThan(2 * cloneIdleTimeoutMs);
        expect(await readFile(path.join(destination, '127'))).toEqual(await readFile(path.join(source, '127')));
      }
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(root, { recursive: true, force: true });
    }
  },
);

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
      const child = fork('reader.cjs', [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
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
