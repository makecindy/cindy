import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateDirectoryDiskBytes, invalidateWorktreeSizeCache, readLastWorktreeSizeEstimate } from '../idleWorktreeCleanup';
import { worktreeProbeQueue } from '../worktreeProbeQueue';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn((_command, _args, _options, callback) => {
    const child = new EventEmitter();
    queueMicrotask(() => {
      callback(new Error('du unavailable'), '', '');
      child.emit('close', 1);
    });
    return child;
  }),
}));

vi.mock('../windowsDirectorySizeCore', () => ({
  measureWindowsDirectory: async () => 'unavailable',
}));

describe('worktree size fallback', () => {
  let root: string;
  let file: string;
  let controller: AbortController;

  beforeEach(async () => {
    vi.spyOn(os, 'loadavg').mockReturnValue([0, 0, 0]);
    controller = new AbortController();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'worktree-size-'));
    file = path.join(root, 'file');
    await fs.writeFile(file, '12345');
    await fs.mkdir(path.join(root, 'nested'));
    await fs.writeFile(path.join(root, 'nested', 'other'), 'abc');
  });

  afterEach(async () => {
    controller.abort();
    await worktreeProbeQueue.whenIdle();
    vi.restoreAllMocks();
    invalidateWorktreeSizeCache(root);
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each(['EACCES', 'EIO'])('keeps readable bytes as a lower bound after lstat fails with %s', async (code) => {
    const lstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      if (target === file) throw Object.assign(new Error(code), { code });
      return lstat(target, options);
    });

    const result = await estimateDirectoryDiskBytes(root, 'before-removal');
    if (process.platform === 'win32') {
      expect(execFile).not.toHaveBeenCalled();
    } else {
      expect(execFile).toHaveBeenCalledWith(expect.any(String), expect.arrayContaining(['-sk', root]), expect.anything(), expect.any(Function));
    }
    expect(result).toMatchObject({ bytes: 3, approximate: true });
  });

  it('keeps complete reads exact and skips symbolic links', async () => {
    const link = path.join(root, 'link');
    if (process.platform === 'win32') {
      await fs.symlink(path.join(root, 'nested'), link, 'junction');
    } else {
      await fs.symlink(file, link);
    }
    const lstat = vi.spyOn(fs, 'lstat');
    await expect(estimateDirectoryDiskBytes(root, 'before-removal')).resolves.toMatchObject({ bytes: 8, approximate: false });
    expect(lstat.mock.calls.some(([target]) => target === link)).toBe(false);
  });

  it('discards a walk cancelled during a file stat', async () => {
    const lstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      if (target === file) controller.abort();
      return lstat(target, options);
    });

    await expect(estimateDirectoryDiskBytes(root, 'manual', undefined, controller.signal)).resolves.toBeNull();
    await worktreeProbeQueue.whenIdle();
    expect(controller.signal.aborted).toBe(true);
    expect(readLastWorktreeSizeEstimate(root)).toBeNull();
  });
});
