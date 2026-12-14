import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { captureProfileDirectory } from '../../product-token-usage/revocationCore.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { pinDirectory, readPinnedFile } from '../pinnedDirectory.js';

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
const pinFailure = /Physical directory changed|Cannot pin physical directory/;

let scratch: string;
let previousUserDataDir: string;

beforeEach(() => {
  previousUserDataDir = getUserDataDir();
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-dir-test-')));
});

afterEach(() => {
  configureUserDataDir(previousUserDataDir);
  fs.rmSync(scratch, { recursive: true, force: true });
});

it('pins a startup-approved symlinked configured userData root and its children while rejecting linked descendants and unconfigured roots', async () => {
  const physicalTarget = path.join(scratch, 'external-userdata');
  const symlinkRoot = path.join(scratch, 'Cindy');
  const otherSymlinkRoot = path.join(scratch, 'Other');
  const nested = path.join(symlinkRoot, 'owners', 'A');
  const outside = path.join(scratch, 'outside');
  fs.mkdirSync(physicalTarget, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(physicalTarget, symlinkRoot, dirLinkType);
  fs.symlinkSync(physicalTarget, otherSymlinkRoot, dirLinkType);
  fs.mkdirSync(nested, { recursive: true });
  const file = path.join(nested, 'data.txt');
  fs.writeFileSync(file, 'hello');

  configureUserDataDir(symlinkRoot);

  const rootPin = pinDirectory(symlinkRoot, symlinkRoot);
  try {
    const physicalStat = fs.lstatSync(physicalTarget, { bigint: true });
    expect(rootPin.stat.dev).toBe(physicalStat.dev);
    expect(rootPin.stat.ino).toBe(physicalStat.ino);
  } finally {
    rootPin.close();
  }

  const childPin = pinDirectory(symlinkRoot, nested);
  try {
    expect(fs.readFileSync(path.join(childPin.path, 'data.txt'), 'utf8')).toBe('hello');
  } finally {
    childPin.close();
  }

  const bytes = await readPinnedFile(symlinkRoot, file, 1024);
  expect(bytes.toString('utf8')).toBe('hello');

  expect(() => pinDirectory(otherSymlinkRoot, otherSymlinkRoot)).toThrow(pinFailure);

  const escapedChild = path.join(symlinkRoot, 'owners', 'escaped');
  fs.symlinkSync(outside, escapedChild, dirLinkType);
  expect(() => pinDirectory(symlinkRoot, escapedChild)).toThrow(pinFailure);

  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(outsideFile, 'secret');
  const linkedFile = path.join(nested, 'linked.txt');
  if (process.platform === 'win32') {
    fs.symlinkSync(outside, linkedFile, 'junction');
  } else {
    fs.symlinkSync(outsideFile, linkedFile);
  }
  await expect(readPinnedFile(symlinkRoot, linkedFile, 1024)).rejects.toThrow('Physical directory changed');
});

it('rejects substituting a normal userData root with a link and rejects retargeting or swapping an approved linked root', () => {
  const normalRoot = path.join(scratch, 'normal-userdata');
  const outside = path.join(scratch, 'outside');
  fs.mkdirSync(normalRoot, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  configureUserDataDir(normalRoot);

  const initialPin = pinDirectory(normalRoot, normalRoot);
  initialPin.close();

  fs.rmSync(normalRoot, { recursive: true, force: true });
  fs.symlinkSync(outside, normalRoot, dirLinkType);
  configureUserDataDir(normalRoot);
  expect(() => pinDirectory(normalRoot, normalRoot)).toThrow(pinFailure);
  expect(() => captureProfileDirectory(normalRoot)).toThrow('Profile directory is unavailable');

  const physicalA = path.join(scratch, 'external-a');
  const physicalB = path.join(scratch, 'external-b');
  const linkedRoot = path.join(scratch, 'approved-linked-userdata');
  fs.mkdirSync(physicalA, { recursive: true });
  fs.mkdirSync(physicalB, { recursive: true });
  fs.symlinkSync(physicalA, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);

  const physicalAStat = fs.lstatSync(physicalA, { bigint: true });
  expect(captureProfileDirectory(linkedRoot)).toEqual({
    root: linkedRoot,
    identity: `${physicalAStat.dev}:${physicalAStat.ino}`,
  });

  const movedA = path.join(scratch, 'external-a-moved');
  fs.renameSync(physicalA, movedA);
  fs.mkdirSync(physicalA, { recursive: true });
  expect(() => pinDirectory(linkedRoot, linkedRoot)).toThrow(pinFailure);
  expect(() => captureProfileDirectory(linkedRoot)).toThrow('Profile directory is unavailable');

  fs.rmSync(physicalA, { recursive: true, force: true });
  fs.renameSync(movedA, physicalA);
  fs.unlinkSync(linkedRoot);
  fs.symlinkSync(physicalB, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);
  expect(() => pinDirectory(linkedRoot, linkedRoot)).toThrow(pinFailure);
  expect(() => captureProfileDirectory(linkedRoot)).toThrow('Profile directory is unavailable');

  const replacementDir = path.join(scratch, 'replacement-ordinary-dir');
  fs.mkdirSync(replacementDir, { recursive: true });
  fs.unlinkSync(linkedRoot);
  fs.renameSync(replacementDir, linkedRoot);
  configureUserDataDir(linkedRoot);
  expect(() => pinDirectory(linkedRoot, linkedRoot)).toThrow(pinFailure);
  expect(() => captureProfileDirectory(linkedRoot)).toThrow('Profile directory is unavailable');
});

it('pins a startup-approved userData link targeting a filesystem or volume root and its descendants', async () => {
  const volumeRoot = path.parse(scratch).root;
  const nested = path.join(scratch, 'owners', 'A');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'data.txt'), 'volume-root-ok');
  const volumeLinkRoot = path.join(scratch, 'volume-link-userdata');
  fs.symlinkSync(volumeRoot, volumeLinkRoot, dirLinkType);
  try {
    configureUserDataDir(volumeLinkRoot);
    const volumeStat = fs.lstatSync(volumeRoot, { bigint: true });

    const rootPin = pinDirectory(volumeLinkRoot, volumeLinkRoot, { allowChildChanges: true });
    try {
      expect(rootPin.stat.dev).toBe(volumeStat.dev);
      expect(rootPin.stat.ino).toBe(volumeStat.ino);
    } finally {
      rootPin.close();
    }

    const viaVolumeLink = path.join(volumeLinkRoot, path.relative(volumeRoot, nested));
    const childPin = pinDirectory(volumeLinkRoot, viaVolumeLink);
    try {
      expect(fs.readFileSync(path.join(childPin.path, 'data.txt'), 'utf8')).toBe('volume-root-ok');
    } finally {
      childPin.close();
    }

    const bytes = await readPinnedFile(volumeLinkRoot, path.join(viaVolumeLink, 'data.txt'), 1024);
    expect(bytes.toString('utf8')).toBe('volume-root-ok');
  } finally {
    fs.unlinkSync(volumeLinkRoot);
  }
});
