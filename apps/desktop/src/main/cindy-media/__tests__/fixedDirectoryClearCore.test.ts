import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { pinDirectory as RealPinDirectory } from '../../utils/pinnedDirectory.js';
import { clearPinnedOwnerChatAttachments } from '../fixedDirectoryClearCore.js';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../profileCachePaths.js';

const { pinOverride, realPinRef } = vi.hoisted(() => ({
  pinOverride: { current: null as null | typeof RealPinDirectory },
  realPinRef: { current: null as null | typeof RealPinDirectory },
}));

vi.mock('../../utils/pinnedDirectory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/pinnedDirectory.js')>();
  realPinRef.current = actual.pinDirectory;
  return {
    ...actual,
    pinDirectory: (root: string, directory: string, options?: { allowChildChanges?: boolean }) => (
      pinOverride.current
        ? pinOverride.current(root, directory, options)
        : actual.pinDirectory(root, directory, options)
    ),
  };
});

function createWindowsPinError(info: { code?: string; pinStage?: string; ntStatus?: string; reparseTag?: string; win32Error?: number }) {
  return Object.assign(new Error(`Cannot pin physical directory (stage=${info.pinStage ?? 'unknown'})`), {
    code: info.code ?? 'PRECONDITION_FAILED',
    ...(info.pinStage !== undefined ? { pinStage: info.pinStage } : {}),
    ...(info.ntStatus !== undefined ? { ntStatus: info.ntStatus } : {}),
    ...(info.reparseTag !== undefined ? { reparseTag: info.reparseTag } : {}),
    ...(info.win32Error !== undefined ? { win32Error: info.win32Error } : {}),
  });
}

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return await run();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

function trackDeletesAfter(isRevoked: () => boolean) {
  const counts = { unlink: 0, rmdir: 0 };
  const origAsyncUnlink = fsp.unlink.bind(fsp);
  const origSyncUnlink = fs.unlinkSync.bind(fs);
  const origAsyncRmdir = fsp.rmdir.bind(fsp);
  const origSyncRmdir = fs.rmdirSync.bind(fs);
  vi.spyOn(fsp, 'unlink').mockImplementation((async (t: fs.PathLike) => { if (isRevoked()) counts.unlink += 1; return origAsyncUnlink(t); }) as typeof fsp.unlink);
  vi.spyOn(fs, 'unlinkSync').mockImplementation(((t: fs.PathLike) => { if (isRevoked()) counts.unlink += 1; return origSyncUnlink(t); }) as typeof fs.unlinkSync);
  vi.spyOn(fsp, 'rmdir').mockImplementation((async (t: fs.PathLike, ...r: unknown[]) => { if (isRevoked()) counts.rmdir += 1; return (origAsyncRmdir as (...a: unknown[]) => Promise<void>)(t, ...r); }) as typeof fsp.rmdir);
  vi.spyOn(fs, 'rmdirSync').mockImplementation(((t: fs.PathLike, ...r: unknown[]) => { if (isRevoked()) counts.rmdir += 1; return (origSyncRmdir as (...a: unknown[]) => void)(t, ...r); }) as typeof fs.rmdirSync);
  return counts;
}

afterEach(() => {
  pinOverride.current = null;
  vi.restoreAllMocks();
});

describe('fixedDirectoryClearCore P1 regressions', () => {
  it('distinguishes checked directory from Linux handle symlink anchor when clearing nested directories', async () => {
    const scratch = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'clear-linux-sim-')));
    const profile = path.join(scratch, 'profile');
    const fakeProcFdDir = path.join(scratch, 'proc-self-fd');
    await fsp.mkdir(profile, { recursive: true });
    await fsp.mkdir(fakeProcFdDir, { recursive: true });
    let nextFd = 100;
    try {
      const ownerA = chatAttachmentOwnerCacheRoot(profile, 'owner-a');
      const ownerB = chatAttachmentOwnerCacheRoot(profile, 'owner-b');
      const deepDir = path.join(ownerA, 'lvl1', 'lvl2');
      await fsp.mkdir(deepDir, { recursive: true });
      await fsp.mkdir(ownerB, { recursive: true });
      await fsp.writeFile(path.join(ownerA, 'top.bin'), 'top');
      await fsp.writeFile(path.join(deepDir, 'deep.bin'), 'deep');
      await fsp.writeFile(path.join(ownerB, 'sibling.bin'), 'keep');

      pinOverride.current = (root, directory, options) => {
        const pinned = realPinRef.current!(root, directory, options);
        const linkPath = path.join(fakeProcFdDir, String(nextFd++));
        fs.symlinkSync(directory, linkPath);
        return { path: linkPath, stat: pinned.stat, close: () => pinned.close() };
      };

      const result = await clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {});
      expect(result).toEqual({ cleared: true, hadTarget: true, removedFiles: 2, removedDirs: 3 });
      await expect(fsp.access(ownerA)).rejects.toThrow();
      expect(await fsp.readFile(path.join(ownerB, 'sibling.bin'), 'utf8')).toBe('keep');
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });

  it('rejects logical directory swap even while Linux handle symlink still points to the displaced directory', async () => {
    const scratch = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'clear-linux-swap-')));
    const profile = path.join(scratch, 'profile');
    const fakeProcFdDir = path.join(scratch, 'proc-self-fd');
    const displaced = path.join(scratch, 'displaced-nested');
    const outsideTarget = path.join(scratch, 'outside-target');
    await fsp.mkdir(profile, { recursive: true });
    await fsp.mkdir(fakeProcFdDir, { recursive: true });
    await fsp.mkdir(outsideTarget, { recursive: true });
    await fsp.writeFile(path.join(outsideTarget, 'protected.txt'), 'safe');
    let nextFd = 200;
    try {
      const ownerA = chatAttachmentOwnerCacheRoot(profile, 'owner-a');
      const nested = path.join(ownerA, 'nested');
      await fsp.mkdir(nested, { recursive: true });
      await fsp.writeFile(path.join(nested, 'inner.bin'), 'inner');

      let swapped = false;
      let nestedHandleLink = '';
      const realReaddir = fsp.readdir.bind(fsp);
      const before = fs.lstatSync(nested, { bigint: true });
      expect(before.ino).not.toBe(0n);
      let attempted = 0;
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      pinOverride.current = (_root, directory) => {
        const stat = fs.lstatSync(directory, { bigint: true });
        const linkPath = path.join(fakeProcFdDir, String(nextFd++));
        fs.symlinkSync(directory, linkPath, linkType);
        if (directory === nested) nestedHandleLink = linkPath;
        return { path: linkPath, stat, close() {} };
      };
      vi.spyOn(fsp, 'readdir').mockImplementation((async (dirPath: fs.PathLike, ...rest: unknown[]) => {
        const names = await (realReaddir as (...args: unknown[]) => Promise<unknown>)(dirPath, ...rest);
        if (dirPath === nestedHandleLink && Array.isArray(names) && names.includes('inner.bin')) {
          attempted++;
          fs.renameSync(nested, displaced);
          fs.symlinkSync(outsideTarget, nested, linkType);
          fs.unlinkSync(nestedHandleLink);
          fs.symlinkSync(displaced, nestedHandleLink, linkType);
          swapped = true;
        }
        return names;
      }) as typeof fsp.readdir);

      await expect(clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})).rejects.toThrow(/PRECONDITION_FAILED/);
      expect(attempted).toBe(1);
      expect(swapped).toBe(true);
      expect(fs.lstatSync(nested).isSymbolicLink()).toBe(true);
      expect(fs.statSync(nestedHandleLink, { bigint: true }).ino).toBe(before.ino);
      expect(fs.lstatSync(displaced, { bigint: true }).ino).toBe(before.ino);
      expect(fs.statSync(nested, { bigint: true }).ino).not.toBe(before.ino);
      expect(fs.statSync(nested, { bigint: true }).ino).toBe(fs.lstatSync(outsideTarget, { bigint: true }).ino);
      expect(await fsp.readFile(path.join(outsideTarget, 'protected.txt'), 'utf8')).toBe('safe');
      expect(await fsp.readFile(path.join(displaced, 'inner.bin'), 'utf8')).toBe('inner');
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });

  it('keeps both directories intact when rename of a pinned child is busy', async () => {
    const scratch = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'clear-pin-busy-')));
    const profile = path.join(scratch, 'profile');
    const nested = path.join(chatAttachmentOwnerCacheRoot(profile, 'owner-a'), 'nested');
    const displaced = path.join(scratch, 'displaced');
    const outside = path.join(scratch, 'outside');
    try {
      await fsp.mkdir(nested, { recursive: true });
      await fsp.mkdir(outside);
      await fsp.writeFile(path.join(nested, 'inner.bin'), 'inner');
      await fsp.writeFile(path.join(outside, 'protected.txt'), 'safe');
      const before = fs.lstatSync(nested, { bigint: true });
      const other = fs.lstatSync(outside, { bigint: true });
      const read = fsp.readdir.bind(fsp);
      let attempts = 0;
      if (process.platform !== 'win32') {
        vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
          throw Object.assign(new Error('pinned directory'), { code: 'EBUSY' });
        });
      }
      const deletes = trackDeletesAfter(() => attempts > 0);
      vi.spyOn(fsp, 'readdir').mockImplementation((async (dir: fs.PathLike, ...rest: unknown[]) => {
        const names = await (read as (...args: unknown[]) => Promise<unknown>)(dir, ...rest);
        if (Array.isArray(names) && names.includes('inner.bin')) {
          attempts++;
          fs.renameSync(nested, displaced);
        }
        return names;
      }) as typeof fsp.readdir);
      await expect(clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})).rejects.toMatchObject({ code: 'EBUSY' });
      expect(attempts).toBe(1);
      expect(deletes).toEqual({ unlink: 0, rmdir: 0 });
      expect(fs.existsSync(displaced)).toBe(false);
      expect(fs.lstatSync(nested, { bigint: true }).ino).toBe(before.ino);
      expect(fs.lstatSync(outside, { bigint: true }).ino).toBe(other.ino);
      expect(await fsp.readFile(path.join(nested, 'inner.bin'), 'utf8')).toBe('inner');
      expect(await fsp.readFile(path.join(outside, 'protected.txt'), 'utf8')).toBe('safe');
    } finally {
      vi.restoreAllMocks();
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });

  it('treats genuinely missing empty cache under a verified Windows profile root as a no-op while preserving all other identity rejections', async () => {
    const scratch = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'clear-win-sim-')));
    const profile = path.join(scratch, 'profile');
    await fsp.mkdir(profile, { recursive: true });
    const cacheRoot = chatAttachmentCacheRoot(profile);
    const verifiedRootPin: typeof RealPinDirectory = (_root, directory) => {
      if (directory === cacheRoot) throw createWindowsPinError({ pinStage: 'open_child', ntStatus: '0xc0000034' });
      return { path: directory, stat: fs.lstatSync(directory, { bigint: true }), close() {} };
    };
    try {
      pinOverride.current = verifiedRootPin;
      expect(await withPlatform('win32', () => clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})))
        .toEqual({ cleared: true, hadTarget: false, removedFiles: 0, removedDirs: 0 });
      expect(fs.lstatSync(cacheRoot, { bigint: true, throwIfNoEntry: false })).toBeUndefined();
      await expect(withPlatform('linux', () => clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})))
        .rejects.toThrow(/PRECONDITION_FAILED/);

      const rejectedErrors = [
        createWindowsPinError({ pinStage: 'attr_reparse', reparseTag: '0xa0000003' }),
        createWindowsPinError({ pinStage: 'verify' }),
        createWindowsPinError({ pinStage: 'open_root', win32Error: 2 }),
        createWindowsPinError({ pinStage: 'open_child', ntStatus: '0xc0000022' }),
        createWindowsPinError({ pinStage: 'open_child', ntStatus: '0xc0000043' }),
        createWindowsPinError({ pinStage: 'open_child', ntStatus: '0xc000003a' }),
        createWindowsPinError({ pinStage: 'open_child' }),
        Object.assign(new Error('Physical directory changed'), { code: 'PRECONDITION_FAILED' }),
      ];
      for (const err of rejectedErrors) {
        pinOverride.current = (_root, directory) => {
          if (directory === cacheRoot) throw err;
          return { path: directory, stat: fs.lstatSync(directory, { bigint: true }), close() {} };
        };
        await expect(withPlatform('win32', () => clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})))
          .rejects.toThrow(/PRECONDITION_FAILED/);
      }

      pinOverride.current = (_root, directory) => {
        throw directory === cacheRoot
          ? createWindowsPinError({ pinStage: 'open_child', ntStatus: '0xc0000034' })
          : createWindowsPinError({ pinStage: 'attr_reparse', reparseTag: '0xa0000003' });
      };
      await expect(withPlatform('win32', () => clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})))
        .rejects.toThrow(/PRECONDITION_FAILED/);

      const missingProfile = path.join(scratch, 'does-not-exist-profile');
      pinOverride.current = () => { throw Object.assign(new Error('Physical directory does not exist'), { code: 'ENOENT' }); };
      await expect(withPlatform('win32', () => clearPinnedOwnerChatAttachments(missingProfile, 'owner-a', () => {})))
        .rejects.toThrow();

      await fsp.symlink(path.join(scratch, 'dangling-target'), cacheRoot);
      pinOverride.current = verifiedRootPin;
      await expect(withPlatform('win32', () => clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {})))
        .rejects.toThrow(/PRECONDITION_FAILED/);
      await fsp.unlink(cacheRoot);
    } finally {
      await fsp.rm(scratch, { recursive: true, force: true });
    }
  });

  it('never invokes unlink or rmdir after authority loss triggered during async lstat/readdir', async () => {
    const profile = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'clear-revoke-')));
    try {
      const ownerA = chatAttachmentOwnerCacheRoot(profile, 'owner-a');
      const victimFile = path.join(ownerA, 'victim.bin');
      await fsp.mkdir(path.join(ownerA, 'nested'), { recursive: true });
      await fsp.writeFile(victimFile, 'must-survive');

      let revoked = false;
      let asyncVictimLstats = 0;
      const origAsyncLstat = fsp.lstat.bind(fsp);
      const origSyncLstat = fs.lstatSync.bind(fs);
      vi.spyOn(fsp, 'lstat').mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
        const res = await (origAsyncLstat as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
        if (String(target).endsWith('victim.bin') && ++asyncVictimLstats === 2) revoked = true;
        return res;
      }) as typeof fsp.lstat);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
        const res = (origSyncLstat as (...a: unknown[]) => unknown)(target, ...rest);
        if (String(target).endsWith('victim.bin')) revoked = true;
        return res;
      }) as typeof fs.lstatSync);
      const fileCounts = trackDeletesAfter(() => revoked);

      await expect(clearPinnedOwnerChatAttachments(profile, 'owner-a', () => {
        if (revoked) throwIpcError('PRECONDITION_FAILED', 'authority lost');
      })).rejects.toThrow(/PRECONDITION_FAILED/);
      expect(revoked).toBe(true);
      expect(fileCounts).toEqual({ unlink: 0, rmdir: 0 });
      expect(await fsp.readFile(victimFile, 'utf8')).toBe('must-survive');

      vi.restoreAllMocks();

      const ownerB = chatAttachmentOwnerCacheRoot(profile, 'owner-b');
      const subDir = path.join(ownerB, 'sub-keep');
      await fsp.mkdir(subDir, { recursive: true });
      let dirRevoked = false;
      let asyncSubLstats = 0;
      let subReaddirDone = false;
      const origAsyncReaddir2 = fsp.readdir.bind(fsp);
      const origAsyncLstat2 = fsp.lstat.bind(fsp);
      const origSyncLstat2 = fs.lstatSync.bind(fs);
      vi.spyOn(fsp, 'readdir').mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
        const res = await (origAsyncReaddir2 as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
        if (Array.isArray(res) && res.length === 0) subReaddirDone = true;
        return res;
      }) as typeof fsp.readdir);
      vi.spyOn(fsp, 'lstat').mockImplementation((async (target: fs.PathLike, ...rest: unknown[]) => {
        const res = await (origAsyncLstat2 as (...a: unknown[]) => Promise<unknown>)(target, ...rest);
        if (String(target).endsWith('sub-keep') && ++asyncSubLstats === 2) dirRevoked = true;
        return res;
      }) as typeof fsp.lstat);
      vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, ...rest: unknown[]) => {
        const res = (origSyncLstat2 as (...a: unknown[]) => unknown)(target, ...rest);
        if (subReaddirDone && String(target).endsWith('sub-keep')) dirRevoked = true;
        return res;
      }) as typeof fs.lstatSync);
      const dirCounts = trackDeletesAfter(() => dirRevoked);

      await expect(clearPinnedOwnerChatAttachments(profile, 'owner-b', () => {
        if (dirRevoked) throwIpcError('PRECONDITION_FAILED', 'authority lost before rmdir');
      })).rejects.toThrow(/PRECONDITION_FAILED/);
      expect(dirRevoked).toBe(true);
      expect(dirCounts).toEqual({ unlink: 0, rmdir: 0 });
      expect(fs.lstatSync(subDir, { bigint: true }).isDirectory()).toBe(true);
    } finally {
      await fsp.rm(profile, { recursive: true, force: true });
    }
  });
});
