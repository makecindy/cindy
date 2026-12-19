import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { resolveApprovedUserDataDirectory } from '../approvedUserDataRoot.js';
import { openMaintenanceDirectory } from '../maintenanceDirectory.js';
import { openWindowsMaintenanceDirectory } from '../windowsMaintenanceDirectory.js';

vi.mock('../windowsMaintenanceDirectory.js', () => ({
  openWindowsMaintenanceDirectory: vi.fn((directory: string) => ({ path: directory, identity: 'windows-identity', close: () => undefined })),
}));

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
const posixOnly = process.platform === 'win32' ? it.skip : it;

function approvedAt(physicalPath: string, existingPhysicalPath: string) {
  const stat = fs.lstatSync(existingPhysicalPath, { bigint: true });
  return { status: 'approved', physicalPath, physicalIdentity: `${stat.dev}:${stat.ino}`, existingPhysicalPath };
}

let scratch: string;
let previousUserDataDir: string;

beforeEach(() => {
  previousUserDataDir = getUserDataDir();
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-directory-test-')));
  vi.mocked(openWindowsMaintenanceDirectory).mockClear();
});

afterEach(() => {
  configureUserDataDir(previousUserDataDir);
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('resolves an approved junction-backed userData directory and not-yet-created descendants to physical paths', () => {
  const physicalRoot = path.join(scratch, 'physical-userdata');
  const linkedRoot = path.join(scratch, 'Cindy');
  fs.mkdirSync(path.join(physicalRoot, 'owners', 'A'), { recursive: true });
  fs.symlinkSync(physicalRoot, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);

  expect(resolveApprovedUserDataDirectory(linkedRoot)).toEqual(approvedAt(physicalRoot, physicalRoot));
  expect(resolveApprovedUserDataDirectory(path.join(linkedRoot, 'owners', 'A'))).toEqual(
    approvedAt(path.join(physicalRoot, 'owners', 'A'), path.join(physicalRoot, 'owners', 'A')),
  );
  expect(resolveApprovedUserDataDirectory(path.join(linkedRoot, 'workspace-migrations', 'history', 'h1'))).toEqual(
    approvedAt(path.join(physicalRoot, 'workspace-migrations', 'history', 'h1'), physicalRoot),
  );
  expect(resolveApprovedUserDataDirectory(path.join(scratch, 'elsewhere'))).toEqual({ status: 'not-approved' });
});

it('resolves an approved ancestor link with physical suffixes to the physical subtree', () => {
  const realParent = path.join(scratch, 'real-parent');
  const aliasParent = path.join(scratch, 'alias-parent');
  const configuredRoot = path.join(aliasParent, 'Cindy');
  fs.mkdirSync(path.join(realParent, 'Cindy', 'owners'), { recursive: true });
  fs.symlinkSync(realParent, aliasParent, dirLinkType);
  configureUserDataDir(configuredRoot);

  expect(resolveApprovedUserDataDirectory(path.join(configuredRoot, 'owners'))).toEqual(
    approvedAt(path.join(realParent, 'Cindy', 'owners'), path.join(realParent, 'Cindy', 'owners')),
  );
});

it('rejects a linked directory inside the approved userData root', () => {
  const physicalRoot = path.join(scratch, 'physical-userdata');
  const linkedRoot = path.join(scratch, 'Cindy');
  const escapeTarget = path.join(scratch, 'escape-target');
  fs.mkdirSync(physicalRoot, { recursive: true });
  fs.mkdirSync(escapeTarget, { recursive: true });
  fs.symlinkSync(physicalRoot, linkedRoot, dirLinkType);
  fs.symlinkSync(escapeTarget, path.join(physicalRoot, 'escaped'), dirLinkType);
  configureUserDataDir(linkedRoot);

  expect(resolveApprovedUserDataDirectory(path.join(linkedRoot, 'escaped'))).toEqual({ status: 'invalidated' });
});

it('rejects retargeting or swapping the approved link after it was recorded', () => {
  const physicalA = path.join(scratch, 'physical-a');
  const physicalB = path.join(scratch, 'physical-b');
  const linkedRoot = path.join(scratch, 'Cindy');
  fs.mkdirSync(physicalA, { recursive: true });
  fs.mkdirSync(physicalB, { recursive: true });
  fs.symlinkSync(physicalA, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);
  expect(resolveApprovedUserDataDirectory(linkedRoot)).toEqual(approvedAt(physicalA, physicalA));

  fs.unlinkSync(linkedRoot);
  fs.symlinkSync(physicalB, linkedRoot, dirLinkType);
  expect(resolveApprovedUserDataDirectory(linkedRoot)).toEqual({ status: 'invalidated' });

  fs.unlinkSync(linkedRoot);
  fs.mkdirSync(linkedRoot);
  expect(resolveApprovedUserDataDirectory(linkedRoot)).toEqual({ status: 'invalidated' });
});

posixOnly('refuses an approved directory whose tree was swapped for another one before it was opened', () => {
  const physicalRoot = path.join(scratch, 'physical-userdata');
  const linkedRoot = path.join(scratch, 'Cindy');
  fs.mkdirSync(physicalRoot, { recursive: true });
  fs.symlinkSync(physicalRoot, linkedRoot, 'dir');
  configureUserDataDir(linkedRoot);

  const realOpenSync = fs.openSync;
  const movedRoot = path.join(scratch, 'approved-moved');
  const decoyRoot = path.join(scratch, 'decoy');
  let swapped = false;
  vi.spyOn(fs, 'openSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
    if (!swapped) {
      swapped = true;
      fs.renameSync(physicalRoot, movedRoot);
      fs.mkdirSync(decoyRoot);
      fs.renameSync(decoyRoot, physicalRoot);
    }
    const fd = realOpenSync(target, rest[0] as number, rest[1] as number | undefined);
    if (String(target).endsWith('physical-userdata')) {
      fs.renameSync(physicalRoot, decoyRoot);
      fs.renameSync(movedRoot, physicalRoot);
    }
    return fd;
  }) as unknown as typeof fs.openSync);

  try {
    expect(() => openMaintenanceDirectory(linkedRoot)).toThrow('Directory changed');
  } finally {
    vi.restoreAllMocks();
  }
});

posixOnly('opens maintenance directories beneath an approved linked root and creates missing tails physically', () => {
  const physicalRoot = path.join(scratch, 'physical-userdata');
  const linkedRoot = path.join(scratch, 'Cindy');
  const migrations = path.join(physicalRoot, 'workspace-migrations');
  fs.mkdirSync(path.join(physicalRoot, 'owners'), { recursive: true });
  fs.symlinkSync(physicalRoot, linkedRoot, 'dir');
  configureUserDataDir(linkedRoot);

  const opened = openMaintenanceDirectory(path.join(linkedRoot, 'owners', 'A'), { createTail: 1 });
  try {
    const physicalStat = fs.lstatSync(path.join(physicalRoot, 'owners', 'A'), { bigint: true });
    const anchorStat = fs.statSync(opened.path, { bigint: true });
    expect(anchorStat.dev).toBe(physicalStat.dev);
    expect(anchorStat.ino).toBe(physicalStat.ino);
    expect(opened.identity).toBe(`${physicalStat.dev}:${physicalStat.ino}`);
  } finally {
    opened.close();
  }

  let missing: NodeJS.ErrnoException | undefined;
  try {
    openMaintenanceDirectory(path.join(linkedRoot, 'read-only-missing'));
  } catch (error) {
    missing = error as NodeJS.ErrnoException;
  }
  expect(missing?.code).toBe('ENOENT');

  const parent = openMaintenanceDirectory(migrations, { createTail: Infinity });
  try {
    const history = openMaintenanceDirectory(path.sep + path.join('history', 'h1'), { createTail: 2, parent });
    try {
      expect(fs.statSync(path.join(migrations, 'history', 'h1'), { bigint: true }).isDirectory()).toBe(true);
    } finally {
      history.close();
    }
  } finally {
    parent.close();
  }
});

posixOnly('refuses to open through a linked child or a retargeted approved root', () => {
  const physicalA = path.join(scratch, 'physical-a');
  const physicalB = path.join(scratch, 'physical-b');
  const linkedRoot = path.join(scratch, 'Cindy');
  const escapeTarget = path.join(scratch, 'escape-target');
  fs.mkdirSync(path.join(physicalA, 'owners'), { recursive: true });
  fs.mkdirSync(physicalB, { recursive: true });
  fs.mkdirSync(escapeTarget, { recursive: true });
  fs.symlinkSync(physicalA, linkedRoot, 'dir');
  fs.symlinkSync(escapeTarget, path.join(physicalA, 'escaped'), 'dir');
  configureUserDataDir(linkedRoot);

  expect(() => openMaintenanceDirectory(path.join(linkedRoot, 'escaped'))).toThrow('Directory changed');

  fs.unlinkSync(linkedRoot);
  fs.symlinkSync(physicalB, linkedRoot, 'dir');
  expect(() => openMaintenanceDirectory(path.join(linkedRoot, 'owners'))).toThrow('Directory changed');
});

it('hands the approved physical directory and options to the Windows maintenance walker', () => {
  const physicalRoot = path.join(scratch, 'physical-userdata');
  const linkedRoot = path.join(scratch, 'Cindy');
  const outside = path.join(scratch, 'outside');
  fs.mkdirSync(path.join(physicalRoot, 'workspace-migrations'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(physicalRoot, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);

  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  try {
    const opened = openMaintenanceDirectory(path.join(linkedRoot, 'workspace-migrations'), { createTail: 2, expectedIdentity: 'expected-identity' });
    expect(opened.identity).toBe('windows-identity');
    expect(vi.mocked(openWindowsMaintenanceDirectory).mock.calls.at(-1)).toEqual([
      path.join(physicalRoot, 'workspace-migrations'), 2, true, 'expected-identity',
    ]);
    openMaintenanceDirectory(outside);
    expect(vi.mocked(openWindowsMaintenanceDirectory).mock.calls.at(-1)).toEqual([outside, 0, false, undefined]);
  } finally {
    platform.mockRestore();
  }
});

it('rejects invalidated roots before opening anything for Windows', () => {
  const physicalRoot = path.join(scratch, 'physical-userdata');
  const linkedRoot = path.join(scratch, 'Cindy');
  const escapeTarget = path.join(scratch, 'escape-target');
  fs.mkdirSync(physicalRoot, { recursive: true });
  fs.mkdirSync(escapeTarget, { recursive: true });
  fs.symlinkSync(physicalRoot, linkedRoot, dirLinkType);
  fs.symlinkSync(escapeTarget, path.join(physicalRoot, 'escaped'), dirLinkType);
  configureUserDataDir(linkedRoot);

  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  try {
    expect(() => openMaintenanceDirectory(path.join(linkedRoot, 'escaped'))).toThrow('Directory changed');
    expect(openWindowsMaintenanceDirectory).not.toHaveBeenCalled();
  } finally {
    platform.mockRestore();
  }
});

it('closes and rejects an open whose approved mapping changed mid-open', () => {
  const physicalA = path.join(scratch, 'physical-a');
  const physicalB = path.join(scratch, 'physical-b');
  const linkedRoot = path.join(scratch, 'Cindy');
  fs.mkdirSync(path.join(physicalA, 'owners'), { recursive: true });
  fs.mkdirSync(physicalB, { recursive: true });
  fs.symlinkSync(physicalA, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);

  const close = vi.fn();
  vi.mocked(openWindowsMaintenanceDirectory).mockImplementationOnce(() => {
    fs.unlinkSync(linkedRoot);
    fs.symlinkSync(physicalB, linkedRoot, dirLinkType);
    return { path: path.join(physicalA, 'owners'), identity: 'windows-identity', close };
  });

  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  try {
    expect(() => openMaintenanceDirectory(path.join(linkedRoot, 'owners'))).toThrow('Directory changed');
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    platform.mockRestore();
  }
});
