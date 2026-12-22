import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkReservation, forgetReservationRef, releaseCheckout, reserveCheckout } from '../checkoutReservationCore';
import type { WorktreeMeta } from '../types';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let repo: string;
let meta: WorktreeMeta;
let ref: string;
const guard = () => {};
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-reservation-')));
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'original');
  await fs.mkdir(path.join(repo, '.cindy-worktrees'));
  const generation = randomUUID();
  ref = 'refs/cindy/pending/' + generation;
  meta = {
    generation, pendingCommit: git('rev-parse', 'HEAD'), baseRepo: repo, name: 'test',
    path: path.join(repo, '.cindy-worktrees', 'test'), sessionId: 'task', branch: 'cindy/test',
    sourceBranch: 'HEAD', createdAt: new Date().toISOString(),
  };
});
afterEach(async () => { if (repo) await fs.rm(repo, { recursive: true, force: true }); });

it.each(['', 'group'])('restores nested placeholders after a conflict in %s and allows retry', async parent => {
  meta.projectSubdir = 'group/app';
  await reserveCheckout(meta, guard);
  const extra = path.join(meta.path, parent, 'keep.txt');
  await fs.writeFile(extra, 'keep');
  await expect(releaseCheckout(meta, guard)).rejects.toThrow('contains files');
  await checkReservation(meta);
  expect(await fs.readFile(extra, 'utf8')).toBe('keep');
  expect(await fs.readdir(path.join(meta.path, 'group', 'app'))).toEqual([]);
  await fs.unlink(extra);
  await releaseCheckout(meta, guard);
  expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  await forgetReservationRef(meta, guard);
});

it('retains the original commit through a history rewrite, pruning and interrupted checkout', async () => {
  await reserveCheckout(meta, guard);
  await checkReservation(meta);
  await releaseCheckout(meta, guard);
  git('commit', '--allow-empty', '--amend', '-qm', 'replacement');
  git('reflog', 'expire', '--expire=now', '--all');
  git('gc', '--prune=now', '-q');
  expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  expect(git('cat-file', '-t', ref)).toBe('commit');
  await reserveCheckout(meta, guard);
  await checkReservation(meta);
  await releaseCheckout(meta, guard);
  await forgetReservationRef(meta, guard);
  await forgetReservationRef(meta, guard);
  expect(git('for-each-ref', ref)).toBe('');
}, 20_000);

it('refuses stale and symbolic pins without deleting an unrelated commit', async () => {
  await reserveCheckout(meta, guard);
  await releaseCheckout(meta, guard);
  git('commit', '--allow-empty', '-qm', 'other');
  git('update-ref', ref, 'HEAD');
  await expect(reserveCheckout(meta, guard)).rejects.toThrow('commit changed');
  await expect(forgetReservationRef(meta, guard)).rejects.toThrow('commit changed');
  expect(git('rev-parse', ref)).toBe(git('rev-parse', 'HEAD'));
  git('update-ref', 'refs/heads/other', meta.pendingCommit!);
  git('symbolic-ref', ref, 'refs/heads/other');
  await expect(forgetReservationRef(meta, guard)).rejects.toThrow('commit changed');
  expect(git('rev-parse', 'refs/heads/other')).toBe(meta.pendingCommit);
});

it('compensates marker failure only when the operation created the ref', async () => {
  for (const previous of [false, true]) {
    if (previous) git('update-ref', ref, meta.pendingCommit!);
    const write = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(reserveCheckout(meta, guard)).rejects.toThrow('disk full');
    } finally {
      write.mockRestore();
    }
    expect(Boolean(git('for-each-ref', ref))).toBe(previous);
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it.skipIf(process.platform !== 'win32')('retries release after a real Windows cwd lock is released', async () => {
  await reserveCheckout(meta, guard);
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
    cwd: meta.path, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const rmdir = fs.rmdir.bind(fs);
  const busyCodes: string[] = [];
  const attempt = vi.spyOn(fs, 'rmdir').mockImplementation(async (...args) => {
    try {
      await rmdir(...args);
    } catch (error) {
      busyCodes.push((error as NodeJS.ErrnoException).code ?? '');
      child.kill();
      await exit;
      throw error;
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('error', reject);
    });
    await releaseCheckout(meta, guard);
    expect(busyCodes).toEqual(['EBUSY']);
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  } finally {
    attempt.mockRestore();
    child.kill();
    await exit;
  }
});

it('preserves a blocked reservation and permits a later release', async () => {
  await reserveCheckout(meta, guard);
  const blocked = vi.spyOn(fs, 'rmdir').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
  try {
    await expect(releaseCheckout(meta, guard)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(blocked).toHaveBeenCalledTimes(process.platform === 'win32' ? 4 : 1);
    await checkReservation(meta);
    expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  } finally {
    blocked.mockRestore();
  }
  await releaseCheckout(meta, guard);
  await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preserves a replacement marker written after unlink without reporting an extra file', async () => {
  await reserveCheckout(meta, guard);
  const file = path.join(meta.path, '.git');
  const unlink = fs.unlink.bind(fs);
  const replace = vi.spyOn(fs, 'unlink').mockImplementationOnce(async target => {
    await unlink(target);
    await fs.writeFile(file, 'replacement');
  });
  try {
    await expect(releaseCheckout(meta, guard)).rejects.toThrow('reservation changed');
    expect(await fs.readFile(file, 'utf8')).toBe('replacement');
    expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  } finally {
    replace.mockRestore();
  }
});

it('preserves a directory named like Finder metadata and a link to unrelated data', async () => {
  await reserveCheckout(meta, guard);
  const target = path.join(repo, 'outside');
  const added = path.join(meta.path, '.DS_Store');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'keep.txt'), 'keep');
  await fs.mkdir(added);
  await fs.symlink(target, path.join(added, 'link'), 'junction');
  await expect(releaseCheckout(meta, guard)).rejects.toThrow('contains files');
  await checkReservation(meta);
  expect((await fs.lstat(path.join(added, 'link'), { bigint: true })).isSymbolicLink()).toBe(true);
  expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
});

function appleDoubleFixture() {
  const data = Buffer.alloc(4096);
  data.writeUInt32BE(0x00051607, 0);
  data.writeUInt32BE(0x00020000, 4);
  data.write('Mac OS X        ', 8);
  data.writeUInt16BE(2, 24);
  data.writeUInt32BE(9, 26);
  data.writeUInt32BE(50, 30);
  data.writeUInt32BE(3760, 34);
  data.writeUInt32BE(2, 38);
  data.writeUInt32BE(3810, 42);
  data.writeUInt32BE(286, 46);
  return data;
}

it.skipIf(process.platform !== 'darwin')('lets macOS remove the AppleDouble sidecar with the reservation marker', async () => {
  await reserveCheckout(meta, guard);
  const file = path.join(meta.path, '.git');
  const sidecar = path.join(meta.path, '._.git');
  const unlink = fs.unlink.bind(fs);
  const remove = vi.spyOn(fs, 'unlink');
  try {
    if (!(await fs.readdir(meta.path)).includes('._.git')) {
      await fs.writeFile(sidecar, appleDoubleFixture(), { flag: 'wx' });
      remove.mockImplementationOnce(async target => {
        await unlink(target);
        await unlink(sidecar);
      });
    }
    await releaseCheckout(meta, guard);
    expect(remove).toHaveBeenCalledExactlyOnceWith(file);
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    git('worktree', 'add', '-q', '-b', meta.branch, meta.path, ref);
    expect(git('-C', meta.path, 'rev-parse', 'HEAD')).toBe(meta.pendingCommit);
  } finally {
    remove.mockRestore();
  }
});

it.each(['unrelated', 'truncated AppleDouble'])('does not unlink the marker for a %s file named ._.git', async kind => {
  await reserveCheckout(meta, guard);
  const sidecar = path.join(meta.path, '._.git');
  const data = kind === 'unrelated' ? Buffer.alloc(4096, 1) : appleDoubleFixture().subarray(0, 100);
  await fs.writeFile(sidecar, data);
  const remove = vi.spyOn(fs, 'unlink');
  try {
    await expect(releaseCheckout(meta, guard)).rejects.toThrow('contains files');
    expect(remove).not.toHaveBeenCalled();
    await checkReservation(meta);
    expect(await fs.readFile(sidecar)).toEqual(data);
  } finally {
    remove.mockRestore();
  }
});

it('preserves a file named ._.git that appears during release, even when restoring the marker would overwrite it', async () => {
  await reserveCheckout(meta, guard);
  const sidecar = path.join(meta.path, '._.git');
  const unlink = fs.unlink.bind(fs);
  const remove = vi.spyOn(fs, 'unlink').mockImplementationOnce(async target => {
    await unlink(target);
    await fs.writeFile(sidecar, 'keep', { flag: 'wx' });
  });
  try {
    await expect(releaseCheckout(meta, guard)).rejects.toThrow('contains files');
    expect(remove).toHaveBeenCalledExactlyOnceWith(path.join(meta.path, '.git'));
    expect(await fs.readFile(sidecar, 'utf8')).toBe('keep');
    if (process.platform === 'darwin') {
      await expect(fs.lstat(path.join(meta.path, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      await checkReservation(meta);
    }
    expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  } finally {
    remove.mockRestore();
  }
});

it('refuses release when the reservation contains another file', async () => {
  await reserveCheckout(meta, guard);
  const added = path.join(meta.path, 'keep.txt');
  await fs.writeFile(added, 'keep');
  await expect(releaseCheckout(meta, guard)).rejects.toThrow('contains files');
  await checkReservation(meta);
  expect(await fs.readFile(added, 'utf8')).toBe('keep');
});

it.skipIf(process.platform !== 'win32')('retries Windows EPERM but stops when the guard is cancelled', async () => {
  await reserveCheckout(meta, guard);
  const aborted = new AbortController();
  const assertCurrent = () => aborted.signal.throwIfAborted();
  const remove = vi.spyOn(fs, 'rmdir').mockImplementationOnce(async () => {
    aborted.abort(new Error('cancelled'));
    throw Object.assign(new Error('permission busy'), { code: 'EPERM' });
  });
  try {
    await expect(releaseCheckout(meta, assertCurrent)).rejects.toThrow('cancelled');
    expect(remove).toHaveBeenCalledOnce();
    await checkReservation(meta);
  } finally {
    remove.mockRestore();
  }
  await releaseCheckout(meta, guard);
  await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform !== 'win32')('stops retry when a file appears in the reserved directory', async () => {
  await reserveCheckout(meta, guard);
  const added = path.join(meta.path, 'keep.txt');
  const remove = vi.spyOn(fs, 'rmdir').mockImplementationOnce(async () => {
    await fs.writeFile(added, 'keep');
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  try {
    await expect(releaseCheckout(meta, guard)).rejects.toThrow('contains files');
    expect(remove).toHaveBeenCalledOnce();
    await checkReservation(meta);
    expect(await fs.readFile(added, 'utf8')).toBe('keep');
  } finally {
    remove.mockRestore();
  }
});

it.skipIf(process.platform !== 'win32')('does not remove or restore a marker into a replaced directory', async () => {
  await reserveCheckout(meta, guard);
  const previous = path.join(path.dirname(meta.path), 'previous');
  const remove = vi.spyOn(fs, 'rmdir').mockImplementationOnce(async () => {
    await fs.rename(meta.path, previous);
    await fs.mkdir(meta.path);
    throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  try {
    await expect(releaseCheckout(meta, guard)).rejects.toThrow('directory changed');
    expect(remove).toHaveBeenCalledOnce();
    expect(await fs.readdir(meta.path)).toEqual([]);
    expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  } finally {
    remove.mockRestore();
  }
});

it.skipIf(process.platform !== 'win32')('retries a transient EPERM and releases only the reserved directory', async () => {
  await reserveCheckout(meta, guard);
  const remove = vi.spyOn(fs, 'rmdir').mockRejectedValueOnce(Object.assign(new Error('permission busy'), { code: 'EPERM' }));
  try {
    await releaseCheckout(meta, guard);
    expect(remove).toHaveBeenCalledTimes(2);
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  } finally {
    remove.mockRestore();
  }
});
