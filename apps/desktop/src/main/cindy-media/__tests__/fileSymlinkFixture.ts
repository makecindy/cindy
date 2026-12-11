import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { expect, vi } from 'vitest';

export function fileSymlinkFixture(target: string, linkPath: string) {
  let native = true;
  try {
    fs.symlinkSync(target, linkPath, 'file');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error;
    native = false;
    fs.linkSync(target, linkPath);
  }

  const identity = fs.lstatSync(linkPath, { bigint: true });
  const originalLstat = fsp.lstat.bind(fsp);
  const spy = native ? undefined : vi.spyOn(fsp, 'lstat').mockImplementation(async (candidate, opts) => {
    const stat = await originalLstat(candidate, opts);
    if (path.resolve(String(candidate)) === path.resolve(linkPath)) {
      const exact = typeof stat.ino === 'bigint' ? stat : await originalLstat(candidate, { bigint: true });
      if (exact.dev === identity.dev && exact.ino === identity.ino) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
          isSymbolicLink: () => true,
          isFile: () => false,
        });
      }
    }
    return stat;
  });

  return {
    restore: () => spy?.mockRestore(),
    expectIntact: () => {
      const current = fs.lstatSync(linkPath, { bigint: true });
      expect(current.isSymbolicLink()).toBe(native);
      expect(current.dev).toBe(identity.dev);
      expect(current.ino).toBe(identity.ino);
    },
  };
}
