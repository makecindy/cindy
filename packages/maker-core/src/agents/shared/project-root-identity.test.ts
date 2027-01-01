import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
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
    lstatSync: vi.fn(actual.lstatSync),
    readdirSync: vi.fn(actual.readdirSync),
    statSync: vi.fn(actual.statSync),
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn(actual.realpathSync.native) }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: vi.fn(actual.lstat),
    readdir: vi.fn(actual.readdir),
    stat: vi.fn(actual.stat),
    realpath: vi.fn(actual.realpath),
  };
});

function shiftDevice(identity: string, delta: bigint): string {
  const [dev, ino] = identity.split(':');
  return `${BigInt(dev!) + delta}:${ino!}`;
}

function fakeStat(dev: bigint, ino: bigint, directory = true): BigIntStats {
  return {
    dev,
    ino,
    isDirectory: () => directory,
    isSymbolicLink: () => !directory,
  } as unknown as BigIntStats;
}

function fakeDirent(name: string, kind: 'dir' | 'symlink' | 'file' = 'dir'): Dirent {
  return {
    name,
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
    isFile: () => kind === 'file',
  } as unknown as Dirent;
}

const hasWindowsShortTmpDir = process.platform === 'win32'
  && path.relative(path.resolve(tmpdir()), realpathSync.native(tmpdir())) !== '';

function readSystemVolumeGuid(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const driveRoot = path.parse(realpathSync.native(tmpdir())).root;
    const out = execFileSync('mountvol', [driveRoot, '/L'], { encoding: 'utf8', windowsHide: true }).trim();
    return /^\\\\\?\\Volume\{[^}]+\}\\$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function readShortName(parentDir: string, entryName: string): string | null {
  try {
    const out = execFileSync('cmd.exe', ['/c', 'dir', '/x', '/ad', parentDir], { encoding: 'utf8', windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const match = /<(?:DIR|JUNCTION)>\s+(\S+)\s+(.+?)(?:\s+\[.*\])?\s*$/i.exec(line);
      if (match && match[2]!.trim().toLowerCase() === entryName.toLowerCase() && match[1]!.includes('~')) {
        return match[1]!;
      }
    }
    return null;
  } catch {
    return null;
  }
}

const windowsVolumeGuid = hasWindowsShortTmpDir ? readSystemVolumeGuid() : null;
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
  onTestFinished(() => rmdir(alias).catch(() => {}));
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

describe.skipIf(!hasWindowsShortTmpDir)('Windows 8.3 short paths on disk', () => {
  it('captures and asynchronously revalidates a real directory given by 8.3 short path', async ({ onTestFinished }) => {
    const shortDir = await mkdtemp(path.join(tmpdir(), 'cindy-short-async-'));
    onTestFinished(() => rm(shortDir, { recursive: true, force: true }));
    const longDir = await realpath(shortDir);
    expect(path.relative(path.resolve(shortDir), longDir)).not.toBe('');

    const registered = await captureProjectRoot(shortDir);
    expect(registered.path).toBe(shortDir);
    expect(registered.canonical).toBe(longDir);
    await expect(assertProjectRoot(registered)).resolves.toBeUndefined();
  });

  it('synchronously revalidates a real directory given by 8.3 short path', async ({ onTestFinished }) => {
    const shortDir = await mkdtemp(path.join(tmpdir(), 'cindy-short-sync-'));
    onTestFinished(() => rm(shortDir, { recursive: true, force: true }));
    const longDir = await realpath(shortDir);

    const registered = await captureProjectRoot(shortDir);
    expect(registered.path).toBe(shortDir);
    expect(registered.canonical).toBe(longDir);
    expect(() => assertProjectRootSync(registered)).not.toThrow();
  });

  it('accepts a short path next to a junction whose target is gone', async ({ onTestFinished }) => {
    const base = await mkdtemp(path.join(tmpdir(), 'cindy-short-sibling-'));
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const longBase = await realpath(base);
    const project = path.join(longBase, 'long-project-name');
    const missing = path.join(longBase, 'missing-target');
    const broken = path.join(longBase, 'broken-junction');
    await mkdir(project);
    await mkdir(missing);
    await symlink(missing, broken, 'junction');
    onTestFinished(() => rmdir(broken).catch(() => {}));
    await rmdir(missing);
    const shortName = readShortName(longBase, 'long-project-name');
    expect(shortName).not.toBeNull();

    const registered = await captureProjectRoot(path.join(longBase, shortName!));
    expect(registered.canonical).toBe(project);
    expect(() => assertProjectRootSync(registered)).not.toThrow();
  });

  it('rejects a short path when an intermediate segment is a junction', async ({ onTestFinished }) => {
    const shortDir = await mkdtemp(path.join(tmpdir(), 'cindy-short-junc-'));
    const target = path.join(shortDir, 'real-target');
    const nested = path.join(target, 'nested');
    const junction = path.join(shortDir, 'via-junction');
    await mkdir(nested, { recursive: true });
    await symlink(target, junction, 'junction');
    onTestFinished(async () => {
      await rmdir(junction).catch(() => {});
      await rm(shortDir, { recursive: true, force: true });
    });
    const throughJunction = path.join(junction, 'nested');
    const registered = await captureProjectRoot(nested);

    await expect(captureProjectRoot(throughJunction)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registered, path: throughJunction })).toThrow();
  });

  it('rejects a registered short-path directory after it is replaced by another directory of the same name', async ({ onTestFinished }) => {
    const shortBase = await mkdtemp(path.join(tmpdir(), 'cindy-short-swap-'));
    onTestFinished(() => rm(shortBase, { recursive: true, force: true }));
    const project = path.join(shortBase, 'project');
    const moved = path.join(shortBase, 'project-old');
    await mkdir(project);

    const registered = await captureProjectRoot(project);
    await rename(project, moved);
    await mkdir(project);

    await expect(assertProjectRoot(registered)).rejects.toThrow();
    expect(() => assertProjectRootSync(registered)).toThrow();
  });

  it('preserves long-path and lowercase-path behavior', async ({ onTestFinished }) => {
    const shortDir = await mkdtemp(path.join(tmpdir(), 'cindy-short-case-'));
    onTestFinished(() => rm(shortDir, { recursive: true, force: true }));
    const longDir = await realpath(shortDir);
    const lowerDir = longDir.toLowerCase();

    const fromLong = await captureProjectRoot(longDir);
    expect(fromLong.path).toBe(longDir);
    expect(fromLong.canonical).toBe(longDir);
    await expect(assertProjectRoot(fromLong)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(fromLong)).not.toThrow();

    const fromLower = await captureProjectRoot(lowerDir);
    expect(fromLower.path).toBe(lowerDir);
    expect(fromLower.canonical).toBe(longDir);
    await expect(assertProjectRoot(fromLower)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(fromLower)).not.toThrow();
  });

  it('rejects NTFS stream suffixes and colon intermediate segments on real directories', async ({ onTestFinished }) => {
    const base = await mkdtemp(path.join(tmpdir(), 'cindy-short-ads-'));
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const realBase = await realpath(base);
    const target = path.join(realBase, 'real-target');
    const nested = path.join(target, 'nested');
    await mkdir(nested, { recursive: true });

    const registeredTarget = await captureProjectRoot(target);
    const registeredNested = await captureProjectRoot(nested);
    const adsLeaf = `${target}::$INDEX_ALLOCATION`;
    const adsMid = path.join(`${target}:$I30:$INDEX_ALLOCATION`, 'nested');

    await expect(captureProjectRoot(adsLeaf)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registeredTarget, path: adsLeaf })).toThrow();
    await expect(captureProjectRoot(adsMid)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registeredNested, path: adsMid })).toThrow();
  });

  it.skipIf(!windowsVolumeGuid)('rejects Volume GUID junctions (long, short, and UNC) while still allowing real short names', async (ctx) => {
    const base = await mkdtemp(path.join(tmpdir(), 'cindy-vol-junc-'));
    const realBase = await realpath(base);
    const target = path.join(realBase, 'real-target');
    const junction = path.join(realBase, 'VolumeGuidJunctionTest');
    await mkdir(target, { recursive: true });
    const driveRoot = path.parse(target).root;
    const volTarget = `${windowsVolumeGuid!}${target.slice(driveRoot.length)}`;
    execFileSync('cmd.exe', ['/c', 'mklink', '/J', junction, volTarget], { windowsHide: true });
    ctx.onTestFinished(async () => {
      await rmdir(junction).catch(() => {});
      await rm(base, { recursive: true, force: true });
    });

    const registered = await captureProjectRoot(target);
    const driveLetter = driveRoot[0]!;
    const uncTarget = `\\\\localhost\\${driveLetter}$\\${target.slice(driveRoot.length)}`;
    const uncJunc = `\\\\localhost\\${driveLetter}$\\${junction.slice(driveRoot.length)}`;

    await expect(captureProjectRoot(junction)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registered, path: junction })).toThrow();
    await expect(captureProjectRoot(uncJunc)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registered, path: uncJunc, canonical: uncTarget })).toThrow();

    const juncShortName = readShortName(realBase, 'VolumeGuidJunctionTest');
    const targetShortName = readShortName(realBase, 'real-target');
    if (!juncShortName || !targetShortName) {
      ctx.skip();
      return;
    }

    const juncShort = path.join(realBase, juncShortName);
    const uncJuncShort = `\\\\localhost\\${driveLetter}$\\${juncShort.slice(driveRoot.length)}`;

    await expect(captureProjectRoot(juncShort)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registered, path: juncShort })).toThrow();
    await expect(captureProjectRoot(uncJuncShort)).rejects.toThrow();
    expect(() => assertProjectRootSync({ ...registered, path: uncJuncShort, canonical: uncTarget })).toThrow();

    await rmdir(junction);
    const realShort = path.join(realBase, targetShortName);
    const fromShort = await captureProjectRoot(realShort);
    expect(fromShort.path).toBe(realShort);
    expect(fromShort.canonical).toBe(target);
    expect(() => assertProjectRootSync(fromShort)).not.toThrow();
  });
});

describe('Windows 8.3 verification logic with mocked fs', () => {
  const volume = path.parse(process.cwd()).root;
  const users = path.join(volume, 'Users');
  const shortUser = path.join(users, 'EXAMP~1');
  const shortRepo = path.join(shortUser, 'repo');
  const longUser = path.join(users, 'ExampleUser');
  const longRepo = path.join(longUser, 'repo');

  function installMockFs(
    statsByPath: Map<string, BigIntStats>,
    canonicalTarget: string,
    platform: NodeJS.Platform,
    entriesByDir: Map<string, Dirent[]> = new Map([[users, [fakeDirent('ExampleUser', 'dir')]]]),
    followStatsByPath: Map<string, BigIntStats> = statsByPath,
  ) {
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const prevLstat = vi.mocked(lstat).getMockImplementation();
    const prevLstatSync = vi.mocked(lstatSync).getMockImplementation();
    const prevStat = vi.mocked(stat).getMockImplementation();
    const prevStatSync = vi.mocked(statSync).getMockImplementation();
    const prevReaddir = vi.mocked(readdir).getMockImplementation();
    const prevReaddirSync = vi.mocked(readdirSync).getMockImplementation();
    const prevRealpath = vi.mocked(realpath).getMockImplementation();
    const prevRealpathNative = vi.mocked(realpathSync.native).getMockImplementation();
    const readFrom = (table: Map<string, BigIntStats>, target: unknown) => {
      const value = table.get(String(target));
      if (!value) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return value;
    };
    const listDir = (target: unknown) => {
      const entries = entriesByDir.get(String(target));
      if (!entries) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return entries;
    };
    vi.mocked(lstat).mockImplementation(async (target) => readFrom(statsByPath, target));
    vi.mocked(lstatSync).mockImplementation((target) => readFrom(statsByPath, target));
    vi.mocked(stat).mockImplementation(async (target) => readFrom(followStatsByPath, target));
    vi.mocked(statSync).mockImplementation((target) => readFrom(followStatsByPath, target));
    vi.mocked(readdir).mockImplementation(async (target) => listDir(target) as unknown as Awaited<ReturnType<typeof readdir>>);
    vi.mocked(readdirSync).mockImplementation((target) => listDir(target) as unknown as ReturnType<typeof readdirSync>);
    vi.mocked(realpath).mockImplementation(async () => canonicalTarget);
    vi.mocked(realpathSync.native).mockImplementation(() => canonicalTarget);
    return () => {
      platformSpy.mockRestore();
      if (prevLstat) vi.mocked(lstat).mockImplementation(prevLstat);
      if (prevLstatSync) vi.mocked(lstatSync).mockImplementation(prevLstatSync);
      if (prevStat) vi.mocked(stat).mockImplementation(prevStat);
      if (prevStatSync) vi.mocked(statSync).mockImplementation(prevStatSync);
      if (prevReaddir) vi.mocked(readdir).mockImplementation(prevReaddir);
      if (prevReaddirSync) vi.mocked(readdirSync).mockImplementation(prevReaddirSync);
      if (prevRealpath) vi.mocked(realpath).mockImplementation(prevRealpath);
      if (prevRealpathNative) vi.mocked(realpathSync.native).mockImplementation(prevRealpathNative);
    };
  }

  it.skipIf(path.sep !== '\\')('registers and revalidates a Windows zero-inode volume root and its directories', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(7n, 0n)],
      [users, fakeStat(7n, 20n)],
      [longUser, fakeStat(7n, 30n)],
      [longRepo, fakeStat(7n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32'));
    const registered = await captureProjectRoot(longRepo);
    expect(registered.ancestors).toEqual(['7:0', '7:20', '7:30', '7:40']);
    const persisted = JSON.parse(JSON.stringify(registered));
    await expect(assertProjectRoot(persisted)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(persisted)).not.toThrow();
    await expect(resolvePersistedProjectRoot(persisted)).resolves.toEqual(registered);
    expect(resolvePersistedProjectRootSync(persisted)).toEqual(registered);
    stats.set(volume, fakeStat(8n, 0n));
    await expect(resolvePersistedProjectRoot(persisted)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(persisted)).toThrow();
    stats.set(volume, fakeStat(7n, 0n));
    stats.set(longUser, fakeStat(7n, 0n));
    await expect(assertProjectRoot(persisted)).rejects.toThrow();
    expect(() => assertProjectRootSync(persisted)).toThrow();
    stats.set(longUser, fakeStat(7n, 31n));
    await expect(assertProjectRoot(persisted)).rejects.toThrow();
    expect(() => assertProjectRootSync(persisted)).toThrow();
  });

  it.skipIf(path.sep !== '\\')('keeps canonical ancestor checks with zero-inode Windows volume roots', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(7n, 0n)],
      [users, fakeStat(7n, 20n)],
      [shortUser, fakeStat(7n, 30n)],
      [shortRepo, fakeStat(7n, 40n)],
      [longUser, fakeStat(7n, 30n)],
      [longRepo, fakeStat(7n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32'));
    const registered = await captureProjectRoot(shortRepo);
    await expect(assertProjectRoot(registered)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(registered)).not.toThrow();
    stats.set(longUser, fakeStat(7n, 99n));
    await expect(assertProjectRoot(registered)).rejects.toThrow();
    expect(() => assertProjectRootSync(registered)).toThrow();
  });

  it.skipIf(path.sep !== '\\')('accepts a Windows drive root itself without weakening its identity', async ({ onTestFinished }) => {
    const stats = new Map([[volume, fakeStat(7n, 0n)]]);
    onTestFinished(installMockFs(stats, volume, 'win32'));
    const registered = await captureProjectRoot(volume);
    expect(registered.ancestors).toEqual(['7:0']);
    await expect(assertProjectRoot(registered)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(registered)).not.toThrow();
    stats.set(volume, fakeStat(7n, 0n, false));
    await expect(assertProjectRoot(registered)).rejects.toThrow();
    expect(() => assertProjectRootSync(registered)).toThrow();
  });

  it.skipIf(path.sep !== '\\')('rejects zero-inode UNC share roots', async ({ onTestFinished }) => {
    const share = '\\\\server\\share\\';
    const project = path.join(share, 'project');
    const stats = new Map([[share, fakeStat(7n, 0n)], [project, fakeStat(7n, 40n)]]);
    onTestFinished(installMockFs(stats, project, 'win32'));
    await expect(captureProjectRoot(project)).rejects.toThrow();
    expect(() => assertProjectRootSync({ path: project, canonical: project, ancestors: ['7:0', '7:40'] })).toThrow();
  });

  it.each([
    ['win32', 'child', 7n, 0n, true],
    ['win32', 'root', 0n, 0n, true],
    ['win32', 'root', 7n, 0n, false],
    ['darwin', 'root', 7n, 0n, true],
    ['linux', 'root', 7n, 0n, true],
  ] as const)('rejects unsupported zero-inode entries: %s %s dev=%s ino=%s directory=%s', async (
    platform, target, dev, ino, directory,
  ) => {
    const stats = new Map<string, BigIntStats>([[volume, fakeStat(7n, 10n)], [users, fakeStat(7n, 20n)]]);
    stats.set(target === 'root' ? volume : users, fakeStat(dev, ino, directory));
    onTestFinished(installMockFs(stats, users, platform));
    await expect(captureProjectRoot(users)).rejects.toThrow();
    expect(() => assertProjectRootSync({ path: users, canonical: users, ancestors: ['7:10', '7:20'] })).toThrow();
  });

  it('accepts matching dev:ino chains across short and canonical paths on win32', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32'));

    const registered = await captureProjectRoot(shortRepo);
    expect(registered).toEqual({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    });
    await expect(assertProjectRoot(registered)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(registered)).not.toThrow();
  });

  it.skipIf(path.sep !== '\\')('rejects when drive root differs even if all segment dev:ino match', async ({ onTestFinished }) => {
    const xRoot = 'X:\\';
    const cRoot = 'C:\\';
    const xUsers = 'X:\\Users';
    const cUsers = 'C:\\Users';
    const xShort = 'X:\\Users\\EXAMP~1';
    const xRepo = 'X:\\Users\\EXAMP~1\\repo';
    const cLong = 'C:\\Users\\ExampleUser';
    const cRepo = 'C:\\Users\\ExampleUser\\repo';
    const stats = new Map<string, BigIntStats>([
      [xRoot, fakeStat(1n, 10n)],
      [cRoot, fakeStat(1n, 10n)],
      [xUsers, fakeStat(1n, 20n)],
      [cUsers, fakeStat(1n, 20n)],
      [xShort, fakeStat(1n, 30n)],
      [cLong, fakeStat(1n, 30n)],
      [xRepo, fakeStat(1n, 40n)],
      [cRepo, fakeStat(1n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, cRepo, 'win32', new Map([[cUsers, [fakeDirent('ExampleUser', 'dir')]]])));

    await expect(captureProjectRoot(xRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: xRepo,
      canonical: cRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('rejects when canonical path has one fewer segment even if all prefix ids match', async ({ onTestFinished }) => {
    const shorterRepo = path.join(volume, 'Users', 'ExampleUser');
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [shorterRepo, fakeStat(1n, 30n)],
    ]);
    onTestFinished(installMockFs(stats, shorterRepo, 'win32'));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: shorterRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('rejects when another link in the parent directory resolves to the same dev:ino', async ({ onTestFinished }) => {
    const aliasLink = path.join(users, 'VolumeGuidJunctionTest');
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
      [aliasLink, fakeStat(1n, 30n)],
    ]);
    const entries = new Map<string, Dirent[]>([
      [users, [fakeDirent('ExampleUser', 'dir'), fakeDirent('VolumeGuidJunctionTest', 'symlink')]],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32', entries));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('never resolves the targets of unrelated sibling links', async ({ onTestFinished }) => {
    const shareLink = path.join(users, 'UnresponsiveShare');
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
      [shareLink, fakeStat(1n, 50n, false)],
    ]);
    const entries = new Map<string, Dirent[]>([
      [users, [fakeDirent('ExampleUser', 'dir'), fakeDirent('UnresponsiveShare', 'symlink')]],
    ]);
    const followed = new Map([...stats, [shareLink, fakeStat(9n, 90n)]]);
    onTestFinished(installMockFs(stats, longRepo, 'win32', entries, followed));
    vi.mocked(stat).mockClear();
    vi.mocked(statSync).mockClear();

    const registered = await captureProjectRoot(shortRepo);
    await expect(assertProjectRoot(registered)).resolves.toBeUndefined();
    expect(() => assertProjectRootSync(registered)).not.toThrow();
    expect(vi.mocked(stat).mock.calls).toEqual([]);
    expect(vi.mocked(statSync).mock.calls).toEqual([]);
  });

  it('rejects when a link in the parent directory cannot be stat-verified', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
    ]);
    const entries = new Map<string, Dirent[]>([
      [users, [fakeDirent('ExampleUser', 'dir'), fakeDirent('UnreadableLink', 'symlink')]],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32', entries));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('rejects when parent directory already contains an entry matching the input segment name', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
    ]);
    const entries = new Map<string, Dirent[]>([
      [users, [fakeDirent('ExampleUser', 'dir'), fakeDirent('examp~1', 'dir')]],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32', entries));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('rejects when any canonical ancestor dev:ino differs on win32', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 99n)],
      [longRepo, fakeStat(1n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32'));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('rejects when canonical path depth differs on win32', async ({ onTestFinished }) => {
    const deeperRepo = path.join(longUser, 'extra', 'repo');
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [path.join(longUser, 'extra'), fakeStat(1n, 35n)],
      [deeperRepo, fakeStat(1n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, deeperRepo, 'win32'));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: deeperRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('rejects when an intermediate segment is a symlink or junction on win32', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n, false)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32'));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('still rejects differing canonical paths on non-win32 platforms', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(1n, 10n)],
      [users, fakeStat(1n, 20n)],
      [shortUser, fakeStat(1n, 30n)],
      [shortRepo, fakeStat(1n, 40n)],
      [longUser, fakeStat(1n, 30n)],
      [longRepo, fakeStat(1n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'linux'));

    await expect(captureProjectRoot(shortRepo)).rejects.toThrow();
    expect(() => assertProjectRootSync({
      path: shortRepo,
      canonical: longRepo,
      ancestors: ['1:10', '1:20', '1:30', '1:40'],
    })).toThrow();
  });

  it('resolves persisted Linux roots across uniform device drift while rejecting replaced ancestors, non-bijective drift, strict checks, and Windows drift', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(10n, 2n)],
      [users, fakeStat(10n, 20n)],
      [longUser, fakeStat(10n, 30n)],
      [longRepo, fakeStat(10n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'linux'));

    const registered = await captureProjectRoot(longRepo);
    const drifted = {
      ...registered,
      ancestors: registered.ancestors.map((entry) => shiftDevice(entry, 17n)),
    };

    await expect(resolvePersistedProjectRoot(drifted)).resolves.toEqual(registered);
    expect(resolvePersistedProjectRootSync(drifted)).toEqual(registered);
    await expect(assertProjectRoot(drifted)).rejects.toThrow();
    expect(() => assertProjectRootSync(drifted)).toThrow();

    const nonBijective = {
      ...registered,
      ancestors: registered.ancestors.map((entry, index) =>
        index === registered.ancestors.length - 1 ? shiftDevice(entry, 50n) : shiftDevice(entry, 17n),
      ),
    };
    await expect(resolvePersistedProjectRoot(nonBijective)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(nonBijective)).toThrow();

    const replacedLeaf = {
      ...drifted,
      ancestors: [...drifted.ancestors.slice(0, -1), '27:41'],
    };
    await expect(resolvePersistedProjectRoot(replacedLeaf)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(replacedLeaf)).toThrow();
  });

  it.skipIf(process.platform === 'win32')('rejects a real replaced directory on disk under Linux even when device drift is allowed', async ({ onTestFinished }) => {
    const base = await mkdtemp(path.join(tmpdir(), 'cindy-project-root-linux-replace-'));
    onTestFinished(() => rm(base, { recursive: true, force: true }));
    const project = path.join(await realpath(base), 'project');
    await mkdir(project, { recursive: true });
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    onTestFinished(() => platformSpy.mockRestore());

    const registered = await captureProjectRoot(project);
    const drifted = {
      ...registered,
      ancestors: registered.ancestors.map((entry) => shiftDevice(entry, 19n)),
    };
    await expect(resolvePersistedProjectRoot(drifted)).resolves.toEqual(registered);
    expect(resolvePersistedProjectRootSync(drifted)).toEqual(registered);

    await rename(project, project + '-old');
    await mkdir(project);
    await expect(resolvePersistedProjectRoot(drifted)).rejects.toThrow('Project directory changed');
    expect(() => resolvePersistedProjectRootSync(drifted)).toThrow('Project directory changed');
  });

  it('rejects persisted device drift on Windows', async ({ onTestFinished }) => {
    const stats = new Map<string, BigIntStats>([
      [volume, fakeStat(10n, 2n)],
      [users, fakeStat(10n, 20n)],
      [longUser, fakeStat(10n, 30n)],
      [longRepo, fakeStat(10n, 40n)],
    ]);
    onTestFinished(installMockFs(stats, longRepo, 'win32'));

    const registered = await captureProjectRoot(longRepo);
    const drifted = {
      ...registered,
      ancestors: registered.ancestors.map((entry) => shiftDevice(entry, 17n)),
    };

    await expect(resolvePersistedProjectRoot(drifted)).rejects.toThrow();
    expect(() => resolvePersistedProjectRootSync(drifted)).toThrow();
  });
});
