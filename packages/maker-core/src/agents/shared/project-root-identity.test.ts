import { realpathSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { assertProjectRootSync, captureProjectRoot } from './project-root-identity.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: actual.realpathSync.native }),
  };
});

it('uses the same canonical path at registration and synchronous revalidation', async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ProjectRoot-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const physical = await realpath(directory);
  const registered = await captureProjectRoot(physical);
  vi.mocked(realpathSync).mockReturnValueOnce(path.join(path.dirname(physical), path.basename(physical).toLowerCase()));
  try {
    expect(() => assertProjectRootSync(registered)).not.toThrow();
  } finally {
    vi.mocked(realpathSync).mockReset();
  }
});

it.skipIf(process.platform !== 'darwin')('revalidates a directory through the macOS system temp alias', async ({ onTestFinished }) => {
  const directory = await mkdtemp('/tmp/cindy-project-root-');
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const registered = await captureProjectRoot(directory);
  expect(registered.canonical).toBe(await realpath(directory));
  expect(() => assertProjectRootSync(registered)).not.toThrow();
});

it('rejects a user symlink even when it points to the registered physical directory', async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const physical = await realpath(directory);
  const registered = await captureProjectRoot(physical);
  const alias = path.join(physical, 'alias');
  await symlink(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(captureProjectRoot(alias)).rejects.toThrow();
  expect(() => assertProjectRootSync({ ...registered, path: alias })).toThrow();
});
