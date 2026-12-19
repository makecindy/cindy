import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn,
}));

import { superviseDaemon } from '../service/supervisor.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../upgrade/versionedStore.js';

let root: string | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  spawn.mockReset();
  if (root) await fs.rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('Windows daemon supervisor', () => {
  it.runIf(process.platform === 'win32')('pipes managed daemon output without inheriting a console', async () => {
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
    spawn.mockReturnValueOnce(child);

    const running = superviseDaemon({
      rootDir: store.paths.root,
      synthetic: true,
      appBundleExecutable: path.join(store.paths.currentLink, 'daemon.mjs'),
    });

    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    const options = spawn.mock.calls[0][2] as { stdio: unknown; windowsHide: unknown };
    expect(options).toEqual(expect.objectContaining({
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }));
    expect(stdoutPipe).toHaveBeenCalledWith(process.stdout);
    expect(stderrPipe).toHaveBeenCalledWith(process.stderr);
    await store.commitRunningVersion('1.0.0');
    child.emit('exit', 0);
    await expect(running).resolves.toBe(0);
  });
});
