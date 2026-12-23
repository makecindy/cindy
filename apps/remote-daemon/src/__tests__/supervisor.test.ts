import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn((..._args: unknown[]): EventEmitter => {
  throw new Error('Unexpected daemon spawn');
}));

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn,
}));

import * as paths from '../paths.js';
import { superviseDaemon } from '../service/supervisor.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../upgrade/versionedStore.js';

let root: string | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  spawn.mockReset();
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('Windows daemon supervisor', () => {
  it('records spawn failures and rollback for a pending Windows release', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-supervisor-'));
    const store = new VersionedDaemonStore(path.join(root, 'service'));
    const sourceDir = path.join(root, 'release');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'daemon.mjs'), 'export {};');
    const expectedSha256 = await computeDirectorySha256(sourceDir);
    await store.stageVersion({ version: '1.0.0', sourceDir, runningVersion: '0.0.0', expectedSha256 });
    await store.activateStagedVersion('0.0.0');
    await store.commitRunningVersion('1.0.0');
    await store.stageVersion({ version: '1.0.1', sourceDir, runningVersion: '1.0.0', expectedSha256 });
    await store.activateStagedVersion('1.0.0');

    const { platform } = process;
    const { buildRemoteDaemonPaths } = paths;
    vi.spyOn(paths, 'buildRemoteDaemonPaths').mockImplementation((dir) => buildRemoteDaemonPaths(dir, platform));
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    spawn.mockImplementation((_executable, args) => {
      const child = new EventEmitter();
      queueMicrotask(() => {
        if ((args as string[]).includes('1.0.1')) child.emit('error', new Error('private executable path'));
        else child.emit('exit', 0);
      });
      return child;
    });

    await expect(superviseDaemon({
      rootDir: store.paths.root,
      synthetic: true,
      appBundleExecutable: path.join(store.paths.currentLink, 'daemon.mjs'),
    })).resolves.toBe(0);
    const content = await fs.readFile(path.join(store.paths.logsDir, 'startup.log'), 'utf8');
    expect(content.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { event: 'startup_failed', time: expect.any(String), code: 'SPAWN_FAILED' },
      { event: 'startup_failed', time: expect.any(String), code: 'SPAWN_FAILED' },
      { event: 'rolled_back', time: expect.any(String) },
    ]);
    expect(await store.readActiveVersion()).toBe('1.0.0');
  });

  it('pipes managed daemon output without inheriting a console', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-supervisor-'));
    const store = new VersionedDaemonStore(path.join(root, 'service'));
    const sourceDir = path.join(root, 'release');
    await fs.mkdir(sourceDir, { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'daemon.mjs'), 'export {};');
    await store.stageVersion({
      version: '1.0.0',
      sourceDir,
      runningVersion: '0.0.0',
      expectedSha256: await computeDirectorySha256(sourceDir),
    });
    await store.activateStagedVersion('0.0.0');

    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    const stdoutPipe = vi.spyOn(child.stdout, 'pipe');
    const stderrPipe = vi.spyOn(child.stderr, 'pipe');
    await store.commitRunningVersion('1.0.0');
    if (process.platform !== 'win32') {
      const { platform } = process;
      const { buildRemoteDaemonPaths } = paths;
      vi.spyOn(paths, 'buildRemoteDaemonPaths').mockImplementation((dir) => buildRemoteDaemonPaths(dir, platform));
      vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    }
    spawn.mockImplementationOnce(() => {
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    });

    try {
      await expect(superviseDaemon({
        rootDir: store.paths.root,
        synthetic: true,
        appBundleExecutable: path.join(store.paths.currentLink, 'daemon.mjs'),
      })).resolves.toBe(0);
    } finally {
      child.stdout.unpipe();
      child.stderr.unpipe();
    }
    expect(spawn).toHaveBeenCalledOnce();
    const options = spawn.mock.calls[0][2] as { stdio: unknown; windowsHide: unknown };
    expect(options).toEqual(expect.objectContaining({
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }));
    expect(stdoutPipe).toHaveBeenCalledWith(process.stdout);
    expect(stderrPipe).toHaveBeenCalledWith(process.stderr);
  });
});
