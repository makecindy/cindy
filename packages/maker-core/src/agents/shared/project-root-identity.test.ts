import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  assertProjectRoot,
  assertProjectRootSync,
  captureProjectRoot,
  resolvePersistedProjectRoot,
  resolvePersistedProjectRootSync,
} from './project-root-identity.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: actual.realpathSync.native }),
  };
});

function shiftDevice(identity: string, delta: bigint): string {
  const [dev, ino] = identity.split(':');
  return `${BigInt(dev!) + delta}:${ino!}`;
}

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

it('keeps strict assertions rejecting device drift by default', async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-strict-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const physical = await realpath(directory);
  const registered = await captureProjectRoot(physical);
  const drifted = {
    ...registered,
    ancestors: registered.ancestors.map((entry) => shiftDevice(entry, 19n)),
  };
  await expect(assertProjectRoot(drifted)).rejects.toThrow();
  expect(() => assertProjectRootSync(drifted)).toThrow();
});

it.skipIf(process.platform !== 'darwin')(
  'resolves persisted macOS roots across uniform device drift and returns a strict live identity',
  async ({ onTestFinished }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-drift-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const physical = await realpath(directory);
    const registered = await captureProjectRoot(physical);
    const drifted = {
      ...registered,
      ancestors: registered.ancestors.map((entry) => shiftDevice(entry, 23n)),
    };

    const liveAsync = await resolvePersistedProjectRoot(drifted);
    const liveSync = resolvePersistedProjectRootSync(drifted);
    expect(liveAsync).toEqual(registered);
    expect(liveSync).toEqual(registered);
    await expect(assertProjectRoot(drifted, { allowDeviceDrift: true })).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(drifted, { allowDeviceDrift: true })).not.toThrow();
    await expect(assertProjectRoot(liveAsync)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(liveSync)).not.toThrow();
  },
);

it.skipIf(process.platform !== 'darwin')(
  'resolves persisted macOS system-alias roots across OS update device and SSV alias inode drift while keeping physical inodes strict',
  async ({ onTestFinished }) => {
    const directory = await mkdtemp('/tmp/cindy-project-root-alias-drift-');
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    const registered = await captureProjectRoot(directory);
    const [aliasEntry, ...physicalEntries] = registered.ancestors;
    const [aliasDev, aliasIno] = aliasEntry!.split(':');
    const drifted = {
      ...registered,
      ancestors: [
        `${BigInt(aliasDev!) + 31n}:${BigInt(aliasIno!) + 777n}`,
        ...physicalEntries.map((entry) => shiftDevice(entry, 31n)),
      ],
    };

    expect(await resolvePersistedProjectRoot(drifted)).toEqual(registered);
    expect(resolvePersistedProjectRootSync(drifted)).toEqual(registered);

    const mismatchedAliasDevice = {
      ...drifted,
      ancestors: [`${BigInt(aliasDev!) + 99n}:${BigInt(aliasIno!) + 777n}`, ...drifted.ancestors.slice(1)],
    };
    await expect(resolvePersistedProjectRoot(mismatchedAliasDevice)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(mismatchedAliasDevice)).toThrow();

    const changedPhysicalInode = {
      ...drifted,
      ancestors: [
        ...drifted.ancestors.slice(0, -1),
        `${BigInt(aliasDev!) + 31n}:${BigInt(physicalEntries.at(-1)!.split(':')[1]!) + 1n}`,
      ],
    };
    await expect(resolvePersistedProjectRoot(changedPhysicalInode)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(changedPhysicalInode)).toThrow();
  },
);

it.skipIf(process.platform !== 'darwin')(
  'rejects non-bijective device boundaries, replaced ancestors, and malformed identities even when device drift is allowed',
  async ({ onTestFinished }) => {
    const base = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-security-'));
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const parent = path.join(await realpath(base), 'parent');
    const child = path.join(parent, 'child');
    await mkdir(child, { recursive: true });
    const registered = await captureProjectRoot(child);

    const splitBoundary = {
      ...registered,
      ancestors: registered.ancestors.map((entry, index) =>
        index === registered.ancestors.length - 1 ? shiftDevice(entry, 50n) : shiftDevice(entry, 11n),
      ),
    };
    await expect(resolvePersistedProjectRoot(splitBoundary)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(splitBoundary)).toThrow();

    for (const bad of ['', '123:0', '123:00', 'not-valid', '1:2:3', null as unknown as string, 42 as unknown as string]) {
      const malformed = {
        ...registered,
        ancestors: [...registered.ancestors.slice(0, -1), bad],
      };
      await expect(resolvePersistedProjectRoot(malformed)).rejects.toThrow('Project directory changed');
      expect(() => resolvePersistedProjectRootSync(malformed)).toThrow('Project directory changed');
    }

    await rename(parent, parent + '-old');
    await mkdir(parent);
    await rename(path.join(parent + '-old', 'child'), child);
    const driftedAfterReplace = {
      ...registered,
      ancestors: registered.ancestors.map((entry) => shiftDevice(entry, 11n)),
    };
    await expect(resolvePersistedProjectRoot(driftedAfterReplace)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(driftedAfterReplace)).toThrow();
  },
);
