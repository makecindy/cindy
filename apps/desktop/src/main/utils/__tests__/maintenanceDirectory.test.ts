import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { openMaintenanceDirectory, realpathForContainment, withMaintenanceAnchor } from '../maintenanceDirectory.js';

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
    expect(rootDir.identity).toBe(`${physicalStat.dev}:${physicalStat.ino}`);
    const verified = openMaintenanceDirectory(linkedRoot, { expectedIdentity: rootDir.identity });
    verified.close();
    expect(() => openMaintenanceDirectory(linkedRoot, { expectedIdentity: '0:0' })).toThrow(/Backup directory authorization changed/);
  } finally {
    rootDir.close();
  }

  const nestedStat = fs.lstatSync(path.join(physical, 'owners', 'A'), { bigint: true });
  const nestedDir = openMaintenanceDirectory(nested);
  try {
    expect(nestedDir.identity).toBe(`${nestedStat.dev}:${nestedStat.ino}`);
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
      expect(dir.identity).toBe(`${volumeStat.dev}:${volumeStat.ino}`);
    } finally {
      dir.close();
    }
  } finally {
    fs.unlinkSync(volumeLink);
  }
});
