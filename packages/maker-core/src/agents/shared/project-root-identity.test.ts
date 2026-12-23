import { realpathSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { assertProjectRootSync, captureProjectRoot, refreshProjectRootIdentityOnDeviceChange } from './project-root-identity.js';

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


it('refreshes a persisted root when only the volume device number changed', async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const physical = await realpath(directory);
  const registered = await captureProjectRoot(physical);
  const recordedWithOldDevice: typeof registered = {
    ...registered,
    ancestors: registered.ancestors.map((id) => {
      const [device, inode] = id.split(':');
      return `${BigInt(device!) + 1n}:${inode}`;
    }),
  };
  const refreshed = await refreshProjectRootIdentityOnDeviceChange(recordedWithOldDevice);
  expect(refreshed).toEqual(registered);
  expect(() => assertProjectRootSync(refreshed!)).not.toThrow();
});

it('does not refresh a persisted root when an inode in the ancestor chain changed', async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const physical = await realpath(directory);
  const registered = await captureProjectRoot(physical);
  const recordedWithChangedInode: typeof registered = {
    ...registered,
    ancestors: registered.ancestors.map((id, index) => {
      const [device, inode] = id.split(':');
      return index === registered.ancestors.length - 1 ? `${device}:${BigInt(inode!) + 1n}` : id;
    }),
  };
  await expect(refreshProjectRootIdentityOnDeviceChange(recordedWithChangedInode)).rejects.toThrow();
});

it('does not refresh a persisted root when old devices do not map one-to-one to new devices', async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const physical = await realpath(directory);
  const registered = await captureProjectRoot(physical);
  const currentDevice = registered.ancestors[0]!.split(':')[0]!;
  const aliasedDevice = String(BigInt(currentDevice) + 1n);
  const inconsistent: typeof registered = {
    ...registered,
    ancestors: registered.ancestors.map((id, index) => {
      const [, inode] = id.split(':');
      const device = index === registered.ancestors.length - 1 ? aliasedDevice : currentDevice;
      return `${device}:${inode}`;
    }),
  };
  await expect(refreshProjectRootIdentityOnDeviceChange(inconsistent)).rejects.toThrow();
});
