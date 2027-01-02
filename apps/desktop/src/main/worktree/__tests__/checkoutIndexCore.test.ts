import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { withCheckoutIndex } from '../checkoutIndexCore';
import { GitExecError } from '../gitExec';
import { isConfirmedLongPathCheckoutFailure } from '../longPathCheckout';

const state = vi.hoisted(() => ({ index: '' }));
vi.mock('../gitExec', async original => ({
  ...await original<typeof import('../gitExec')>(),
  gitExec: async () => ({ stdout: state.index + '\n', stderr: '' }),
}));
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'owned-checkout-index-'));
  state.index = path.join(root, 'index');
  await fs.writeFile(state.index, 'old index');
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

it('publishes the private index only after checkout finishes and removes owned resources', async () => {
  await withCheckoutIndex(root, {}, () => {}, async options => {
    const index = options.extraEnv!.GIT_INDEX_FILE;
    expect(await fs.readFile(state.index, 'utf8')).toBe('old index');
    expect(await fs.readFile(index, 'utf8')).toBe('old index');
    await fs.writeFile(index, 'complete index');
  });
  expect(await fs.readFile(state.index, 'utf8')).toBe('complete index');
  expect(await fs.readdir(root)).toEqual(['index']);
});

it.each([false, true])('preserves the live index and respects cleanupUnconfirmed=%s', async cleanupUnconfirmed => {
  const failure = new GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true, cleanupUnconfirmed });
  await expect(withCheckoutIndex(root, {}, () => {}, async options => {
    await fs.writeFile(options.extraEnv!.GIT_INDEX_FILE + '.lock', 'partial');
    throw failure;
  })).rejects.toBe(failure);
  expect(await fs.readFile(state.index, 'utf8')).toBe('old index');
  const files = await fs.readdir(root);
  if (cleanupUnconfirmed) {
    expect(files).toContain('index.lock');
    expect(files.some(file => file.startsWith('cindy-checkout-'))).toBe(true);
  } else expect(files).toEqual(['index']);
});

it('never acquires or deletes a preexisting foreign index lock', async () => {
  await fs.writeFile(state.index + '.lock', 'foreign');
  const checkout = vi.fn();
  await expect(withCheckoutIndex(root, {}, () => {}, checkout)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(checkout).not.toHaveBeenCalled();
  expect(await fs.readFile(state.index + '.lock', 'utf8')).toBe('foreign');
});

it.each([false, true])('retains a recognized long-path index with cleanupUnconfirmed=%s', async unconfirmed => {
  vi.spyOn(os, 'platform').mockReturnValue('win32');
  const failure = new GitExecError({
    args: ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'],
    exitCode: 255, stdout: '', stderr: 'error: unable to create file long-file.txt: Filename too long', cleanupUnconfirmed: unconfirmed,
  });
  await expect(withCheckoutIndex(root, {}, () => {}, async options => {
    await fs.writeFile(options.extraEnv!.GIT_INDEX_FILE, 'recovery index');
    throw failure;
  })).rejects.toBe(failure);
  expect(await fs.readFile(state.index, 'utf8')).toBe(unconfirmed ? 'old index' : 'recovery index');
  const files = await fs.readdir(root);
  if (unconfirmed) {
    expect(files).toContain('index.lock');
    expect(files.some(file => file.startsWith('cindy-checkout-'))).toBe(true);
  } else expect(files).toEqual(['index']);
});

it('does not remove a replacement lock or publish over it', async () => {
  await expect(withCheckoutIndex(root, {}, () => {}, async () => {
    await fs.rename(state.index + '.lock', path.join(root, 'moved-owned-lock'));
    await fs.writeFile(state.index + '.lock', 'foreign replacement');
  })).rejects.toThrow('lock ownership changed');
  expect(await fs.readFile(state.index + '.lock', 'utf8')).toBe('foreign replacement');
  expect(await fs.readFile(state.index, 'utf8')).toBe('old index');
});

it('does not publish or clean up after the owner guard becomes invalid', async () => {
  let current = true;
  await expect(withCheckoutIndex(root, {}, () => { if (!current) throw new Error('owner changed'); }, async () => {
    current = false;
  })).rejects.toThrow('owner changed');
  expect(await fs.readFile(state.index, 'utf8')).toBe('old index');
  expect(await fs.readdir(root)).toContain('index.lock');
});

it('recognizes Windows long-path checkout failures interleaved with git --progress output', async () => {
  vi.spyOn(os, 'platform').mockReturnValue('win32');
  const args = ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'];
  const withProgress = new GitExecError({
    args,
    exitCode: 255,
    stdout: '',
    stderr: [
      'Updating files:  12% (12/100)   \rChecking out files:  50% (50/100), 12.34 MiB | 4.56 MiB/s\rerror: unable to create file deep/path/file.txt: Filename too long',
      'error: unable to create file deep/path/file2.txt: File name too long',
      'Checking out files: 100% (100/100), 24.68 MiB | 5.00 MiB/s, done.',
      '',
    ].join('\r\n'),
  });
  expect(isConfirmedLongPathCheckoutFailure(withProgress)).toBe(true);

  await expect(withCheckoutIndex(root, {}, () => {}, async options => {
    await fs.writeFile(options.extraEnv!.GIT_INDEX_FILE, 'recovery index with progress');
    throw withProgress;
  })).rejects.toBe(withProgress);
  expect(await fs.readFile(state.index, 'utf8')).toBe('recovery index with progress');

  const progressOnly = new GitExecError({
    args,
    exitCode: 255,
    stdout: '',
    stderr: 'Updating files:  50% (50/100)\rUpdating files: 100% (100/100), done.\r\n',
  });
  expect(isConfirmedLongPathCheckoutFailure(progressOnly)).toBe(false);

  const mixedError = new GitExecError({
    args,
    exitCode: 255,
    stdout: '',
    stderr: [
      'Updating files:  50% (50/100)\rerror: unable to create file deep/path/file.txt: Filename too long',
      'error: unable to create file other.txt: Permission denied',
    ].join('\n'),
  });
  expect(isConfirmedLongPathCheckoutFailure(mixedError)).toBe(false);

  const emptyStderr = new GitExecError({ args, exitCode: 255, stdout: '', stderr: '' });
  expect(isConfirmedLongPathCheckoutFailure(emptyStderr)).toBe(false);
});
