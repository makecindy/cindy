import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { openMaintenanceDirectory, realpathForContainment, withMaintenanceAnchor } from '../maintenanceDirectory.js';
import { toUint64StatId } from '../pinnedDirectory.js';

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
const rejected = /Directory is redirected|Directory changed|Physical directory changed|Physical directory does not exist|Backup directory authorization changed|ENOENT/;

let scratch: string;
let previousUserDataDir: string;

beforeEach(() => {
  previousUserDataDir = getUserDataDir();
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-dir-test-')));
});

afterEach(() => {
  configureUserDataDir(previousUserDataDir);
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('opens an approved linked userData root, its subdirectories, createTail dirs, and child handles', async () => {
  const physical = path.join(scratch, 'external-userdata');
  const linkedRoot = path.join(scratch, 'CindyGlobal');
  const nested = path.join(linkedRoot, 'owners', 'A');
  const created = path.join(nested, 'workspace-migrations');
  fs.mkdirSync(path.join(physical, 'owners', 'A'), { recursive: true });
  fs.symlinkSync(physical, linkedRoot, dirLinkType);

  configureUserDataDir(linkedRoot);

  const physicalStat = fs.lstatSync(physical, { bigint: true });
  const rootDir = openMaintenanceDirectory(linkedRoot);
  try {
    expect(rootDir.identity).toBe(`${physicalStat.dev}:${toUint64StatId(physicalStat.ino)}`);
    const verified = openMaintenanceDirectory(linkedRoot, { expectedIdentity: rootDir.identity });
    verified.close();
    expect(() => openMaintenanceDirectory(linkedRoot, { expectedIdentity: '0:0' })).toThrow(/Backup directory authorization changed/);
  } finally {
    rootDir.close();
  }

  const nestedStat = fs.lstatSync(path.join(physical, 'owners', 'A'), { bigint: true });
  const nestedDir = openMaintenanceDirectory(nested);
  try {
    expect(nestedDir.identity).toBe(`${nestedStat.dev}:${toUint64StatId(nestedStat.ino)}`);
  } finally {
    nestedDir.close();
  }

  expect(() => openMaintenanceDirectory(created)).toThrow(rejected);
  expect(() => openMaintenanceDirectory(created, { createTail: 0 })).toThrow(rejected);

  const migrationsDir = openMaintenanceDirectory(created, { createTail: Number.POSITIVE_INFINITY });
  try {
    const file = path.join(migrationsDir.path, 'receipt.json');
    fs.writeFileSync(file, '{"ok":true}');
    expect(fs.readFileSync(path.join(physical, 'owners', 'A', 'workspace-migrations', 'receipt.json'), 'utf8')).toBe('{"ok":true}');

    const resolved = await withMaintenanceAnchor(migrationsDir.path, created, () => realpathForContainment(file));
    expect(resolved).toBe(path.join(physical, 'owners', 'A', 'workspace-migrations', 'receipt.json'));

    const childDir = openMaintenanceDirectory(path.sep + path.join('history', 'bot-1'), { createTail: 2, parent: migrationsDir });
    try {
      fs.writeFileSync(path.join(childDir.path, 'old.json'), '{"old":true}');
      expect(fs.readFileSync(path.join(physical, 'owners', 'A', 'workspace-migrations', 'history', 'bot-1', 'old.json'), 'utf8')).toBe('{"old":true}');
    } finally {
      childDir.close();
    }
  } finally {
    migrationsDir.close();
  }
});

it('supports an approved ancestor link and fails closed on retargeting, replacement, revocation, or suffix links', () => {
  const physicalRoaming = path.join(scratch, 'physical-roaming');
  const alternateRoaming = path.join(scratch, 'alternate-roaming');
  const appData = path.join(scratch, 'AppData');
  const linkedRoaming = path.join(appData, 'Roaming');
  const userDataDir = path.join(linkedRoaming, 'CindyGlobal');
  const migrations = path.join(userDataDir, 'workspace-migrations');
  fs.mkdirSync(path.join(physicalRoaming, 'CindyGlobal'), { recursive: true });
  fs.mkdirSync(path.join(alternateRoaming, 'CindyGlobal'), { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.symlinkSync(physicalRoaming, linkedRoaming, dirLinkType);

  configureUserDataDir(userDataDir);

  const opened = openMaintenanceDirectory(migrations, { createTail: Number.POSITIVE_INFINITY });
  try {
    fs.writeFileSync(path.join(opened.path, 'a.txt'), 'ok');
    expect(fs.readFileSync(path.join(physicalRoaming, 'CindyGlobal', 'workspace-migrations', 'a.txt'), 'utf8')).toBe('ok');

    configureUserDataDir(path.join(scratch, 'other-profile'));
    expect(() => openMaintenanceDirectory(path.sep + path.join('history', 'revoked'), { createTail: 2, parent: opened })).toThrow(rejected);
    expect(() => openMaintenanceDirectory(userDataDir)).toThrow(rejected);
  } finally {
    opened.close();
  }

  configureUserDataDir(userDataDir);

  const linkedPhysical = path.join(scratch, 'linked-physical');
  const linkedRoot = path.join(scratch, 'linked-userdata');
  const alternatePhysical = path.join(scratch, 'alternate-physical');
  fs.mkdirSync(linkedPhysical, { recursive: true });
  fs.mkdirSync(alternatePhysical, { recursive: true });
  fs.symlinkSync(linkedPhysical, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);

  const handle = openMaintenanceDirectory(linkedRoot);
  try {
    fs.unlinkSync(linkedRoot);
    fs.symlinkSync(alternatePhysical, linkedRoot, dirLinkType);
    expect(() => openMaintenanceDirectory(linkedRoot)).toThrow(rejected);
    expect(() => openMaintenanceDirectory(path.sep + 'child', { createTail: 1, parent: handle })).toThrow(rejected);
  } finally {
    handle.close();
  }

  const replacedPhysical = path.join(scratch, 'replaced-physical');
  const movedPhysical = path.join(scratch, 'replaced-physical-moved');
  const replacedRoot = path.join(scratch, 'replaced-userdata');
  fs.mkdirSync(replacedPhysical, { recursive: true });
  fs.symlinkSync(replacedPhysical, replacedRoot, dirLinkType);
  configureUserDataDir(replacedRoot);
  const ok = openMaintenanceDirectory(replacedRoot);
  ok.close();

  fs.renameSync(replacedPhysical, movedPhysical);
  fs.mkdirSync(replacedPhysical, { recursive: true });
  expect(() => openMaintenanceDirectory(replacedRoot)).toThrow(rejected);

  const suffixPhysical = path.join(scratch, 'suffix-physical');
  const suffixLink = path.join(scratch, 'suffix-roaming');
  const suffixUserData = path.join(suffixLink, 'Cindy');
  const outside = path.join(scratch, 'outside');
  fs.mkdirSync(path.join(suffixPhysical, 'Cindy'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(suffixPhysical, suffixLink, dirLinkType);
  configureUserDataDir(suffixUserData);
  const suffixOk = openMaintenanceDirectory(suffixUserData);
  suffixOk.close();

  fs.rmSync(path.join(suffixPhysical, 'Cindy'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(suffixPhysical, 'Cindy'), dirLinkType);
  expect(() => openMaintenanceDirectory(suffixUserData)).toThrow(rejected);

  fs.unlinkSync(linkedRoaming);
  fs.symlinkSync(alternateRoaming, linkedRoaming, dirLinkType);
  expect(() => openMaintenanceDirectory(userDataDir)).toThrow(rejected);
});

it('rejects internal subdirectory links, unapproved links, and keeps normal directories working', () => {
  const physical = path.join(scratch, 'approved-physical');
  const linkedRoot = path.join(scratch, 'approved-root');
  const unapprovedRoot = path.join(scratch, 'unapproved-root');
  const outside = path.join(scratch, 'outside');
  const normalRoot = path.join(scratch, 'normal-root');
  fs.mkdirSync(path.join(physical, 'owners'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.mkdirSync(normalRoot, { recursive: true });
  fs.symlinkSync(physical, linkedRoot, dirLinkType);
  fs.symlinkSync(physical, unapprovedRoot, dirLinkType);
  fs.symlinkSync(outside, path.join(physical, 'owners', 'escaped'), dirLinkType);

  configureUserDataDir(linkedRoot);

  expect(() => openMaintenanceDirectory(unapprovedRoot)).toThrow(rejected);
  expect(() => openMaintenanceDirectory(path.join(linkedRoot, 'owners', 'escaped'))).toThrow(rejected);
  expect(() => openMaintenanceDirectory(path.join(linkedRoot, 'owners', 'escaped', 'sub'), { createTail: Number.POSITIVE_INFINITY })).toThrow(rejected);

  const normalDir = openMaintenanceDirectory(path.join(normalRoot, 'sub'), { createTail: 1 });
  try {
    fs.writeFileSync(path.join(normalDir.path, 'ok.txt'), 'normal');
    expect(fs.readFileSync(path.join(normalRoot, 'sub', 'ok.txt'), 'utf8')).toBe('normal');
  } finally {
    normalDir.close();
  }

  configureUserDataDir(normalRoot);
  const normalMigrations = openMaintenanceDirectory(path.join(normalRoot, 'workspace-migrations'), { createTail: Number.POSITIVE_INFINITY });
  normalMigrations.close();

  fs.rmSync(normalRoot, { recursive: true, force: true });
  fs.symlinkSync(outside, normalRoot, dirLinkType);
  expect(() => openMaintenanceDirectory(normalRoot)).toThrow(rejected);
});

it('opens a startup-approved link targeting a filesystem root', () => {
  const volumeRoot = path.parse(scratch).root;
  const volumeLink = path.join(scratch, 'volume-link');
  fs.symlinkSync(volumeRoot, volumeLink, dirLinkType);
  try {
    configureUserDataDir(volumeLink);
    const volumeStat = fs.lstatSync(volumeRoot, { bigint: true });
    const dir = openMaintenanceDirectory(volumeLink);
    try {
      expect(dir.identity).toBe(`${volumeStat.dev}:${toUint64StatId(volumeStat.ino)}`);
    } finally {
      dir.close();
    }
  } finally {
    fs.unlinkSync(volumeLink);
  }
});

it('rejects parent handle reuse after a createTail directory is moved out and replaced, symlinked, or removed', () => {
  const dest = path.join(scratch, 'dest');
  const link = path.join(scratch, 'link');
  const moved = path.join(scratch, 'moved');
  const movedIntermediate = path.join(scratch, 'moved-intermediate');
  const movedChild = path.join(scratch, 'moved-child');
  const movedSymlinked = path.join(scratch, 'moved-symlinked');
  const movedRemoved = path.join(scratch, 'moved-removed');
  fs.mkdirSync(dest, { recursive: true });
  fs.symlinkSync(dest, link, dirLinkType);
  configureUserDataDir(link);

  const journal = openMaintenanceDirectory(path.join(link, 'journal'), { createTail: 1 });
  try {
    if (process.platform === 'win32') {
      expect(() => fs.renameSync(path.join(dest, 'journal'), moved)).toThrow();
    } else {
      fs.renameSync(path.join(dest, 'journal'), moved);
      fs.mkdirSync(path.join(dest, 'journal'));
      expect(() => openMaintenanceDirectory(path.sep + 'child', { parent: journal, createTail: 1 })).toThrow(rejected);
      expect(fs.existsSync(path.join(moved, 'child'))).toBe(false);
      expect(fs.existsSync(path.join(dest, 'journal', 'child'))).toBe(false);
    }
  } finally {
    journal.close();
  }

  const nestedParent = openMaintenanceDirectory(path.join(link, 'owners', 'sub'), { createTail: 2 });
  try {
    const child = openMaintenanceDirectory(path.sep + 'history', { parent: nestedParent, createTail: 1 });
    try {
      if (process.platform === 'win32') {
        expect(() => fs.renameSync(path.join(dest, 'owners', 'sub', 'history'), movedChild)).toThrow();
      } else {
        fs.renameSync(path.join(dest, 'owners', 'sub', 'history'), movedChild);
        fs.mkdirSync(path.join(dest, 'owners', 'sub', 'history'));
        expect(() => openMaintenanceDirectory(path.sep + 'leaf', { parent: child, createTail: 1 })).toThrow(rejected);
        expect(fs.existsSync(path.join(movedChild, 'leaf'))).toBe(false);
        expect(fs.existsSync(path.join(dest, 'owners', 'sub', 'history', 'leaf'))).toBe(false);
      }
    } finally {
      child.close();
    }

    if (process.platform === 'win32') {
      expect(() => fs.renameSync(path.join(dest, 'owners'), movedIntermediate)).toThrow();
    } else {
      fs.renameSync(path.join(dest, 'owners'), movedIntermediate);
      fs.mkdirSync(path.join(dest, 'owners', 'sub'), { recursive: true });
      expect(() => openMaintenanceDirectory(path.sep + 'other', { parent: nestedParent, createTail: 1 })).toThrow(rejected);
      expect(fs.existsSync(path.join(movedIntermediate, 'sub', 'other'))).toBe(false);
      expect(fs.existsSync(path.join(dest, 'owners', 'sub', 'other'))).toBe(false);
    }
  } finally {
    nestedParent.close();
  }

  const symlinkedTail = openMaintenanceDirectory(path.join(link, 'symlinked-tail'), { createTail: 1 });
  try {
    if (process.platform === 'win32') {
      expect(() => fs.renameSync(path.join(dest, 'symlinked-tail'), movedSymlinked)).toThrow();
    } else {
      fs.renameSync(path.join(dest, 'symlinked-tail'), movedSymlinked);
      fs.symlinkSync(movedSymlinked, path.join(dest, 'symlinked-tail'), dirLinkType);
      expect(() => openMaintenanceDirectory(path.sep + 'child', { parent: symlinkedTail, createTail: 1 })).toThrow(rejected);
      expect(fs.existsSync(path.join(movedSymlinked, 'child'))).toBe(false);
    }
  } finally {
    symlinkedTail.close();
  }

  const removedTail = openMaintenanceDirectory(path.join(link, 'removed-tail'), { createTail: 1 });
  try {
    if (process.platform === 'win32') {
      expect(() => fs.renameSync(path.join(dest, 'removed-tail'), movedRemoved)).toThrow();
    } else {
      fs.renameSync(path.join(dest, 'removed-tail'), movedRemoved);
      expect(() => openMaintenanceDirectory(path.sep + 'child', { parent: removedTail, createTail: 1 })).toThrow(rejected);
      expect(fs.existsSync(path.join(movedRemoved, 'child'))).toBe(false);
    }
  } finally {
    removedTail.close();
  }

  const traversalParent = openMaintenanceDirectory(path.join(link, 'traversal'), { createTail: 1 });
  try {
    for (const badPath of ['/../outside-parent', '/a/../b', '/./foo', '//server/../share/x']) {
      expect(() => openMaintenanceDirectory(badPath, { parent: traversalParent, createTail: 1 })).toThrow(rejected);
    }
    if (process.platform === 'win32') {
      for (const badPath of ['\\a/../b', 'C:/../outside', '\\\\..\\share\\x']) {
        expect(() => openMaintenanceDirectory(badPath, { parent: traversalParent, createTail: 1 })).toThrow(rejected);
      }
    }
  } finally {
    traversalParent.close();
  }
});

it('rejects forward-slash, backslash, and UNC traversal segments under an approved parent on Windows', async () => {
  const configuredPath = 'C:\\CindyGlobal';
  const configuredPhysicalPath = 'D:\\CindyGlobal';
  const physicalPath = 'D:\\CindyGlobal\\traversal';
  const makeStat = (ino: bigint) => ({ dev: 1n, ino, isDirectory: () => true } as unknown as fs.BigIntStats);
  const configuredPhysicalStat = makeStat(10n);
  const physicalStat = makeStat(20n);
  const logicalStat = makeStat(20n);
  const openWindowsMock = vi.fn(() => ({ path: physicalPath, identity: '1:20', close() {} }));
  const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');

  // reset-modules: isolate mocked node:path (path.win32) and Windows backend for traversal validation
  vi.resetModules();
  vi.doMock('node:path', () => ({ ...path.win32, default: path.win32 }));
  vi.doMock('../approvedUserDataRoot.js', () => ({
    resolveApprovedUserDataRoot: () => ({
      status: 'approved',
      configuredPath,
      configuredPhysicalPath,
      configuredPhysicalStat,
      physicalPath,
      physicalStat,
      logicalStat,
      relativeFromConfigured: 'traversal',
    }),
  }));
  vi.doMock('../windowsMaintenanceDirectory.js', () => ({
    openWindowsMaintenanceDirectory: openWindowsMock,
  }));

  try {
    const winModule = await import('../maintenanceDirectory.js');
    const parent = winModule.openMaintenanceDirectory('C:\\CindyGlobal\\traversal', { createTail: 1 });
    try {
      expect(openWindowsMock).toHaveBeenCalledTimes(1);
      for (const badPath of ['/../outside-parent', '/a/../b', '\\a/../b', 'C:/../outside', '/./foo', '//server/../share/x', '\\\\..\\share\\x']) {
        expect(() => winModule.openMaintenanceDirectory(badPath, { parent, createTail: 1 })).toThrow('Directory is redirected');
      }
      expect(openWindowsMock).toHaveBeenCalledTimes(1);
      const valid = winModule.openMaintenanceDirectory('\\child\\sub', { parent, createTail: 2 });
      valid.close();
      expect(openWindowsMock).toHaveBeenCalledTimes(2);
    } finally {
      parent.close();
    }
  } finally {
    vi.doUnmock('node:path');
    vi.doUnmock('../approvedUserDataRoot.js');
    vi.doUnmock('../windowsMaintenanceDirectory.js');
    // reset-modules: clear mocked win32 module cache after test
    vi.resetModules();
    platformSpy.mockRestore();
  }
});
