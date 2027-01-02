import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureProfileDirectory, clearPinnedTokenGrants, TOKEN_GRANTS_FILE } from '../../product-token-usage/revocationCore.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { resolveApprovedUserDataRoot } from '../approvedUserDataRoot.js';
import {
  configureWindowsDirectoryPin,
  pinDirectory,
  publishPinnedSibling,
  publishPinnedSiblingSync,
  readPinnedFile,
  replacePinnedSibling,
  toUint64StatId,
} from '../pinnedDirectory.js';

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

it('rejects an ancestor link retargeted after resolution but before pinning', () => {
  const alias = path.join(scratch, 'alias');
  const parent = path.join(scratch, 'real');
  const other = path.join(scratch, 'other');
  for (const base of [parent, other]) fs.mkdirSync(path.join(base, 'ws'), { recursive: true });
  fs.symlinkSync(parent, alias, dirLinkType);
  const root = path.join(alias, 'ws');
  const retarget = () => {
    fs.unlinkSync(alias);
    fs.symlinkSync(other, alias, dirLinkType);
  };
  const original = fs.openSync;
  const open = vi.spyOn(fs, 'openSync');
  try {
    if (process.platform === 'win32') {
      expect(fs.realpathSync.native(alias)).toBe(parent);
      retarget();
    } else {
      open.mockImplementationOnce((...args: Parameters<typeof fs.openSync>) => {
        retarget();
        return original(...args);
      });
    }
    expect(() => pinDirectory(root, root, { assertRoot: vi.fn() }).close()).toThrow(pinFailure);
    expect(fs.realpathSync.native(alias)).toBe(other);
  } finally {
    open.mockRestore();
  }
});

it('publishes synchronously to a free name in the same folder only', () => {
  const source = path.join(scratch, 'staged');
  const taken = path.join(scratch, 'taken');
  const free = path.join(scratch, 'free');
  fs.writeFileSync(source, 'new');
  fs.writeFileSync(taken, 'kept');
  const { ino } = fs.lstatSync(source, { bigint: true });
  expect(() => publishPinnedSiblingSync(source, taken, ino)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
  expect(fs.readFileSync(taken, 'utf8')).toBe('kept');
  expect(fs.readFileSync(source, 'utf8')).toBe('new');
  fs.mkdirSync(path.join(scratch, 'other'));
  expect(() => publishPinnedSiblingSync(source, path.join(scratch, 'other', 'free'), ino)).toThrow(pinFailure);
  expect(fs.readdirSync(path.join(scratch, 'other'))).toEqual([]);
  publishPinnedSiblingSync(source, free, ino);
  expect(fs.lstatSync(free, { bigint: true }).ino).toBe(ino);
  expect(fs.readFileSync(free, 'utf8')).toBe('new');
});

it('verifies the pinned root before opening a missing child and releases it on rejection', () => {
  const directory = path.join(scratch, 'verified-root');
  fs.mkdirSync(directory);
  const expected = fs.lstatSync(directory, { bigint: true });
  const refused = new Error('Root refused');
  expect(() => pinDirectory(directory, path.join(directory, 'missing'), {
    assertRoot(stat) {
      expect(stat.ino).toBe(expected.ino);
      expect(stat.dev).toBe(expected.dev);
      throw refused;
    },
  })).toThrow(refused);
  fs.renameSync(directory, path.join(scratch, 'released'));
});

it('pins a startup-approved linked userData root, its descendants, and subdirectories while rejecting linked children, hard links, and unconfigured roots', async () => {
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
    if (process.platform === 'win32') {
      expect(() => fs.renameSync(physicalTarget, path.join(scratch, 'moved-while-pinned'))).toThrow();
    }
  } finally {
    rootPin.close();
  }

  const childPin = pinDirectory(symlinkRoot, nested);
  try {
    expect(fs.readFileSync(path.join(childPin.path, 'data.txt'), 'utf8')).toBe('hello');
    if (process.platform === 'win32') {
      expect(() => fs.renameSync(path.join(physicalTarget, 'owners', 'A'), path.join(physicalTarget, 'owners', 'A-moved'))).toThrow();
    }
  } finally {
    childPin.close();
  }

  const subRootPin = pinDirectory(nested, nested);
  try {
    expect(fs.readFileSync(path.join(subRootPin.path, 'data.txt'), 'utf8')).toBe('hello');
  } finally {
    subRootPin.close();
  }

  const bytes = await readPinnedFile(symlinkRoot, file, 1024);
  expect(bytes.toString('utf8')).toBe('hello');

  const grantFile = path.join(physicalTarget, TOKEN_GRANTS_FILE);
  fs.writeFileSync(grantFile, '{"a":1}');
  const captured = captureProfileDirectory(symlinkRoot);
  clearPinnedTokenGrants(captured, () => {});
  expect(fs.readFileSync(grantFile, 'utf8')).toBe('{}');

  expect(() => pinDirectory(otherSymlinkRoot, otherSymlinkRoot)).toThrow(pinFailure);

  const escapedChild = path.join(symlinkRoot, 'owners', 'escaped');
  fs.symlinkSync(outside, escapedChild, dirLinkType);
  expect(() => pinDirectory(symlinkRoot, escapedChild)).toThrow(pinFailure);
  expect(() => pinDirectory(escapedChild, escapedChild)).toThrow(pinFailure);

  const hardLinked = path.join(nested, 'hardlink.txt');
  fs.linkSync(file, hardLinked);
  await expect(readPinnedFile(symlinkRoot, hardLinked, 1024)).rejects.toThrow('Physical directory changed');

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

it('pins a configured userData root whose ancestor directory is a startup-approved link and rejects ancestor retargeting or linked creation', async () => {
  const physicalRoaming = path.join(scratch, 'physical-roaming');
  const alternateRoaming = path.join(scratch, 'alternate-roaming');
  const appData = path.join(scratch, 'AppData');
  const linkedRoaming = path.join(appData, 'Roaming');
  const userDataDir = path.join(linkedRoaming, 'Cindy');
  const nested = path.join(userDataDir, 'owners', 'A');
  const outside = path.join(scratch, 'outside');
  fs.mkdirSync(path.join(physicalRoaming, 'Cindy', 'owners', 'A'), { recursive: true });
  fs.mkdirSync(path.join(alternateRoaming, 'Cindy'), { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(physicalRoaming, linkedRoaming, dirLinkType);
  const file = path.join(nested, 'state.txt');
  fs.writeFileSync(file, 'ancestor-ok');

  configureUserDataDir(userDataDir);

  const physicalUserData = path.join(physicalRoaming, 'Cindy');
  const physicalStat = fs.lstatSync(physicalUserData, { bigint: true });
  const rootPin = pinDirectory(userDataDir, userDataDir);
  try {
    expect(rootPin.stat.dev).toBe(physicalStat.dev);
    expect(rootPin.stat.ino).toBe(physicalStat.ino);
  } finally {
    rootPin.close();
  }

  expect((await readPinnedFile(userDataDir, file, 1024)).toString('utf8')).toBe('ancestor-ok');
  const subPin = pinDirectory(nested, nested);
  subPin.close();
  expect(captureProfileDirectory(userDataDir)).toEqual({
    root: userDataDir,
    identity: `${physicalStat.dev}:${physicalStat.ino}`,
  });

  const escapedChild = path.join(physicalUserData, 'owners', 'escaped');
  fs.symlinkSync(outside, escapedChild, dirLinkType);
  expect(() => pinDirectory(userDataDir, path.join(userDataDir, 'owners', 'escaped'))).toThrow(pinFailure);

  fs.unlinkSync(linkedRoaming);
  fs.symlinkSync(alternateRoaming, linkedRoaming, dirLinkType);
  configureUserDataDir(userDataDir);
  expect(() => pinDirectory(userDataDir, userDataDir)).toThrow(pinFailure);
  expect(() => captureProfileDirectory(userDataDir)).toThrow('Profile directory is unavailable');

  const uncreatedBase = path.join(scratch, 'deferred-appdata');
  const deferredLink = path.join(uncreatedBase, 'Roaming');
  const deferredPhysical = path.join(scratch, 'deferred-physical');
  const deferredUserData = path.join(deferredLink, 'Cindy');
  fs.mkdirSync(uncreatedBase, { recursive: true });
  fs.mkdirSync(deferredPhysical, { recursive: true });
  fs.symlinkSync(deferredPhysical, deferredLink, dirLinkType);

  configureUserDataDir(deferredUserData);
  fs.mkdirSync(deferredUserData, { recursive: true });
  const deferredPin = pinDirectory(deferredUserData, deferredUserData);
  deferredPin.close();

  const capturedDeferred = captureProfileDirectory(deferredUserData);
  const movedDeferred = path.join(scratch, 'deferred-moved');
  fs.renameSync(path.join(deferredPhysical, 'Cindy'), movedDeferred);
  fs.mkdirSync(path.join(deferredPhysical, 'Cindy'), { recursive: true });
  const recreatedDeferredPin = pinDirectory(deferredUserData, deferredUserData);
  recreatedDeferredPin.close();
  expect(() => clearPinnedTokenGrants(capturedDeferred, () => {})).toThrow(/Profile directory changed/);

  const movedPhysicalTarget = path.join(scratch, 'deferred-physical-moved');
  fs.renameSync(deferredPhysical, movedPhysicalTarget);
  fs.mkdirSync(path.join(deferredPhysical, 'Cindy'), { recursive: true });
  expect(() => pinDirectory(deferredUserData, deferredUserData)).toThrow(pinFailure);
  fs.rmSync(deferredPhysical, { recursive: true, force: true });
  fs.renameSync(movedPhysicalTarget, deferredPhysical);

  const linkCreationUserData = path.join(deferredLink, 'CindyLink');
  configureUserDataDir(linkCreationUserData);
  fs.symlinkSync(outside, path.join(deferredPhysical, 'CindyLink'), dirLinkType);
  expect(() => pinDirectory(linkCreationUserData, linkCreationUserData)).toThrow(pinFailure);
});

it('rejects substituting a normal userData root or its ancestor with a link and rejects retargeting or swapping an approved linked root', () => {
  const normalParent = path.join(scratch, 'normal-parent');
  const normalRoot = path.join(normalParent, 'normal-userdata');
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

  const ancestorTestParent = path.join(scratch, 'normal-ancestor-parent');
  const ancestorTestRoot = path.join(ancestorTestParent, 'Cindy');
  const evilParent = path.join(scratch, 'evil-parent');
  fs.mkdirSync(ancestorTestRoot, { recursive: true });
  fs.mkdirSync(path.join(evilParent, 'Cindy'), { recursive: true });
  configureUserDataDir(ancestorTestRoot);
  const okPin = pinDirectory(ancestorTestRoot, ancestorTestRoot);
  okPin.close();

  fs.rmSync(ancestorTestParent, { recursive: true, force: true });
  fs.symlinkSync(evilParent, ancestorTestParent, dirLinkType);
  configureUserDataDir(ancestorTestRoot);
  expect(() => pinDirectory(ancestorTestRoot, ancestorTestRoot)).toThrow(pinFailure);
  expect(() => captureProfileDirectory(ancestorTestRoot)).toThrow('Profile directory is unavailable');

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

it('reports structured non-PII diagnostic metadata from the Windows native pin addon without leaking paths', () => {
  if (process.platform !== 'win32') return;
  const secretName = 'secret-username-segment-42';
  const target = path.join(scratch, secretName, 'real-target');
  const unapprovedLink = path.join(scratch, secretName, 'unapproved-junction');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, unapprovedLink, 'junction');

  let reparseError: (Error & { code?: string; pinStage?: string; reparseTag?: string; fileAttributes?: string }) | undefined;
  try {
    pinDirectory(unapprovedLink, unapprovedLink);
  } catch (err) {
    reparseError = err as typeof reparseError;
  }
  expect(reparseError?.code).toBe('PRECONDITION_FAILED');
  expect(reparseError?.message).toMatch(/^Cannot pin physical directory \(stage=attr_reparse/);
  expect(reparseError?.pinStage).toBe('attr_reparse');
  expect(reparseError?.reparseTag).toBe('0xa0000003');
  expect(reparseError?.message).not.toContain(secretName);
  expect(reparseError?.message).not.toContain('unapproved-junction');

  const missingDir = path.join(scratch, secretName, 'does-not-exist');
  let missingError: (Error & { code?: string; pinStage?: string; ntStatus?: string; win32Error?: number }) | undefined;
  try {
    pinDirectory(scratch, missingDir);
  } catch (err) {
    missingError = err as typeof missingError;
  }
  expect(missingError?.code).toBe('PRECONDITION_FAILED');
  expect(missingError?.message).toMatch(/^Cannot pin physical directory \(stage=open_child/);
  expect(missingError?.pinStage).toBe('open_child');
  expect(missingError?.ntStatus).toBe('0xc0000034');
  expect(missingError?.message).not.toContain(secretName);
  expect(missingError?.message).not.toContain('does-not-exist');
});

it('fails closed without falling back on missing descendants and rejects symlink substitution beneath an ancestor link', () => {
  const physicalTarget = path.join(scratch, 'p1-physical');
  const linkedRoot = path.join(scratch, 'p1-linked-userdata');
  fs.mkdirSync(physicalTarget, { recursive: true });
  fs.symlinkSync(physicalTarget, linkedRoot, dirLinkType);
  configureUserDataDir(linkedRoot);

  const missingDescendant = path.join(linkedRoot, 'child', 'grand');
  expect(resolveApprovedUserDataRoot(missingDescendant)).toEqual({ status: 'missing' });
  let err: (Error & { code?: string }) | undefined;
  try {
    pinDirectory(missingDescendant, missingDescendant);
  } catch (caught) {
    err = caught as Error & { code?: string };
  }
  expect(err?.code).toBe('ENOENT');

  const uncreatedNormalRoot = path.join(scratch, 'missing-normal-parent', 'Cindy');
  configureUserDataDir(uncreatedNormalRoot);
  expect(resolveApprovedUserDataRoot(uncreatedNormalRoot)).toEqual({ status: 'missing' });
  let normalMissingErr: (Error & { code?: string }) | undefined;
  try {
    pinDirectory(uncreatedNormalRoot, uncreatedNormalRoot);
  } catch (caught) {
    normalMissingErr = caught as Error & { code?: string };
  }
  expect(normalMissingErr?.code).toBe('ENOENT');

  const physicalRoaming = path.join(scratch, 'p2-physical-roaming');
  const linkedRoaming = path.join(scratch, 'p2-linked-roaming');
  const multiPendingUserData = path.join(linkedRoaming, 'parent', 'Cindy');
  const outsideTarget = path.join(scratch, 'p2-outside-target');
  fs.mkdirSync(physicalRoaming, { recursive: true });
  fs.mkdirSync(path.join(outsideTarget, 'Cindy'), { recursive: true });
  fs.symlinkSync(physicalRoaming, linkedRoaming, dirLinkType);
  configureUserDataDir(multiPendingUserData);

  const physicalParent = path.join(physicalRoaming, 'parent');
  fs.mkdirSync(physicalParent, { recursive: true });
  expect(resolveApprovedUserDataRoot(multiPendingUserData)).toEqual({ status: 'missing' });

  const physicalCindy = path.join(physicalParent, 'Cindy');
  fs.mkdirSync(physicalCindy, { recursive: true });
  const createdPin = pinDirectory(multiPendingUserData, multiPendingUserData);
  createdPin.close();

  fs.rmSync(physicalParent, { recursive: true, force: true });
  fs.symlinkSync(outsideTarget, physicalParent, dirLinkType);
  expect(resolveApprovedUserDataRoot(multiPendingUserData)).toEqual({ status: 'invalidated' });
  expect(() => pinDirectory(multiPendingUserData, multiPendingUserData)).toThrow(pinFailure);

  if (process.platform === 'win32') {
    const casingPhysical = path.join(scratch, 'casing-physical');
    const casingLink = path.join(scratch, 'casing-link');
    const configuredCasing = path.join(casingLink, 'Cindy');
    fs.mkdirSync(casingPhysical, { recursive: true });
    fs.symlinkSync(casingPhysical, casingLink, 'junction');
    configureUserDataDir(configuredCasing);
    fs.mkdirSync(path.join(casingPhysical, 'cindy'), { recursive: true });
    const pin = pinDirectory(configuredCasing, configuredCasing);
    pin.close();
  }
});

it('normalizes signed int64 BigInt stat IDs above 2^63-1 across TS and the Windows native pin addon', async () => {
  const highBitIno = 0xa47000000013f109n;
  const signedHighBitIno = BigInt.asIntN(64, highBitIno);
  expect(signedHighBitIno).toBe(-6597773454096469751n);

  expect(toUint64StatId(highBitIno)).toBe(highBitIno);
  expect(toUint64StatId(signedHighBitIno)).toBe(highBitIno);
  expect(toUint64StatId(-(1n << 63n))).toBe(1n << 63n);
  expect(toUint64StatId(-1n)).toBe((1n << 64n) - 1n);
  expect(toUint64StatId(0n)).toBe(0n);
  expect(() => toUint64StatId(-(1n << 63n) - 1n)).toThrow(pinFailure);
  expect(() => toUint64StatId(1n << 64n)).toThrow(pinFailure);

  if (process.platform !== 'win32') return;

  const defaultBinary = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../resources/tools/windows-directory-pin/directory_pin.node',
  );
  const nativeAddon = createRequire(import.meta.url)(defaultBinary) as {
    open(directory: string, leaf: boolean, parent?: object): object;
    verify(pin: object, device: bigint, inode: bigint): void;
    replaceSibling(source: string, name: string, inode: bigint, replaceIfExists?: boolean): void;
    close(pin: object): void;
  };

  const realDir = path.join(scratch, 'high-bit-native');
  const realFile = path.join(realDir, 'source.tmp');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(realFile, 'payload');
  const dirStat = fs.lstatSync(realDir, { bigint: true });

  const handle = nativeAddon.open(path.toNamespacedPath(realDir), true);
  try {
    nativeAddon.verify(handle, dirStat.dev, dirStat.ino);

    const captureStage = (fn: () => void) => {
      try {
        fn();
        return undefined;
      } catch (err) {
        return (err as Error & { pinStage?: string }).pinStage;
      }
    };

    expect(captureStage(() => nativeAddon.verify(handle, dirStat.dev, signedHighBitIno))).toBe('verify_identity');
    expect(captureStage(() => nativeAddon.verify(handle, dirStat.dev, highBitIno))).toBe('verify_identity');
    expect(captureStage(() => nativeAddon.verify(handle, dirStat.dev, 0n))).toBe('verify_args');
    expect(captureStage(() => nativeAddon.verify(handle, dirStat.dev, -(1n << 63n) - 1n))).toBe('verify_args');
    expect(captureStage(() => nativeAddon.verify(handle, dirStat.dev, 1n << 64n))).toBe('verify_args');

    expect(captureStage(() => nativeAddon.replaceSibling(path.toNamespacedPath(realFile), 'dest.txt', signedHighBitIno))).toBe('replace_verify');
    expect(captureStage(() => nativeAddon.replaceSibling(path.toNamespacedPath(realFile), 'dest.txt', highBitIno))).toBe('replace_verify');
    expect(captureStage(() => nativeAddon.replaceSibling(path.toNamespacedPath(realFile), 'dest.txt', 0n))).toBe('replace_args');
    expect(captureStage(() => nativeAddon.replaceSibling(path.toNamespacedPath(realFile), 'dest.txt', -(1n << 63n) - 1n))).toBe('replace_args');
    expect(captureStage(() => nativeAddon.replaceSibling(path.toNamespacedPath(realFile), 'dest.txt', 1n << 64n))).toBe('replace_args');
  } finally {
    nativeAddon.close(handle);
  }

  const stubModulePath = path.join(scratch, 'pin-stub.cjs');
  const recordedLogPath = path.join(scratch, 'pin-stub-calls.json');
  fs.writeFileSync(
    stubModulePath,
    `const fs = require('node:fs');
const logPath = ${JSON.stringify(recordedLogPath)};
const calls = [];
function flush() { fs.writeFileSync(logPath, JSON.stringify(calls)); }
module.exports = {
  open() { return {}; },
  verify(_pin, dev, ino) { calls.push({ op: 'verify', dev: dev.toString(16), ino: ino.toString(16) }); flush(); },
  replaceSibling(_src, _name, inode, replaceIfExists) { calls.push({ op: 'replaceSibling', inode: inode.toString(16), replaceIfExists: replaceIfExists ?? true }); flush(); },
  close() {},
};
`,
  );

  const realLstatSync = fs.lstatSync.bind(fs);
  const targetDir = path.join(scratch, 'high-bit-root');
  fs.mkdirSync(targetDir, { recursive: true });
  configureWindowsDirectoryPin(stubModulePath);
  const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => {
    const stat = realLstatSync(target, options as never);
    if (options && typeof options === 'object' && 'bigint' in options && options.bigint && typeof target === 'string' && path.resolve(target).toLowerCase() === path.resolve(targetDir).toLowerCase()) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: signedHighBitIno });
    }
    return stat;
  }) as typeof fs.lstatSync);

  try {
    const pinned = pinDirectory(targetDir, targetDir);
    try {
      expect(pinned.stat.ino).toBe(signedHighBitIno);
    } finally {
      pinned.close();
    }
    replacePinnedSibling(path.join(targetDir, 'a.tmp'), path.join(targetDir, 'a.json'), signedHighBitIno, true);
    await publishPinnedSibling(path.join(targetDir, 'b.tmp'), path.join(targetDir, 'b.json'), signedHighBitIno);
    const recorded = JSON.parse(fs.readFileSync(recordedLogPath, 'utf8')) as Array<{ op: string; dev?: string; ino?: string; inode?: string; replaceIfExists?: boolean }>;
    expect(recorded.some(call => call.op === 'verify' && call.ino === highBitIno.toString(16))).toBe(true);
    expect(recorded.some(call => call.op === 'replaceSibling' && call.inode === highBitIno.toString(16) && call.replaceIfExists === true)).toBe(true);
    expect(recorded.some(call => call.op === 'replaceSibling' && call.inode === highBitIno.toString(16) && call.replaceIfExists === false)).toBe(true);
  } finally {
    lstatSpy.mockRestore();
    configureWindowsDirectoryPin(defaultBinary);
  }
});
