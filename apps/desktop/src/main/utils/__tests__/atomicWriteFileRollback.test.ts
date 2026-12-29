import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { atomicWriteFileSync, readAtomicFileSync } from '../atomicWriteFile';

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeWorkspace(contents?: string): { root: string; file: string; backup: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-atomic-rollback-'));
  roots.push(root);
  const file = path.join(root, 'state.json');
  if (contents !== undefined) fs.writeFileSync(file, contents);
  return { root, file, backup: `${file}.bak` };
}

function listPrevFiles(root: string): string[] {
  return fs.readdirSync(root).filter((name) => name.endsWith('.prev'));
}

function listTmpFiles(root: string): string[] {
  return fs.readdirSync(root).filter((name) => name.endsWith('.tmp'));
}

describe('atomicWriteFileSync rollback safety', () => {
  it.each(['EEXIST', 'EPERM'] as const)(
    'does not overwrite a competitor main file on rollback when swap fails after %s',
    (firstCode) => {
      const { root, file, backup } = makeWorkspace('old-main');
      const realRename = fs.renameSync;
      const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
      let tempRenames = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file) {
          tempRenames += 1;
          if (tempRenames === 1) throw Object.assign(new Error(firstCode), { code: firstCode });
          fs.writeFileSync(file, 'competitor-main');
          throw swapError;
        }
        return realRename(from, to);
      });

      expect(() => atomicWriteFileSync(file, 'writer-new')).toThrow(swapError);
      expect(fs.readFileSync(file, 'utf8')).toBe('competitor-main');
      expect(fs.readFileSync(backup, 'utf8')).toBe('old-main');
      expect(listTmpFiles(root)).toEqual([]);
      expect(listPrevFiles(root)).toEqual([]);
    },
  );

  it('restores latest main without deleting it or touching .bak when preserveExistingBackup swap fails without competitor', () => {
    const { root, file, backup } = makeWorkspace('latest-main');
    fs.writeFileSync(backup, 'older-bak');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    let tempRenames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        throw swapError;
      }
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true })).toThrow(swapError);
    expect(fs.readFileSync(file, 'utf8')).toBe('latest-main');
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);
  });

  it('keeps competitor main, .prev, and .bak intact when preserveExistingBackup rollback hits EEXIST', () => {
    const { root, file, backup } = makeWorkspace('latest-main');
    fs.writeFileSync(backup, 'older-bak');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('swap eexist'), { code: 'EEXIST' });
    let tempRenames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        fs.writeFileSync(file, 'competitor-main');
        throw swapError;
      }
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true })).toThrow(swapError);
    expect(fs.readFileSync(file, 'utf8')).toBe('competitor-main');
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    const prevFiles = listPrevFiles(root);
    expect(prevFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, prevFiles[0]!), 'utf8')).toBe('latest-main');
    expect(listTmpFiles(root)).toEqual([]);
  });

  it('does not overwrite competitor main with .bak when preserveExistingBackup starts without a main file', () => {
    const { root, file, backup } = makeWorkspace();
    fs.writeFileSync(backup, 'older-bak');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
    let tempRenames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        fs.writeFileSync(file, 'competitor-main');
        throw swapError;
      }
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true })).toThrow(swapError);
    expect(fs.readFileSync(file, 'utf8')).toBe('competitor-main');
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);
  });

  it('keeps .bak intact without creating main when preserveExistingBackup starts without a main file and swap fails', () => {
    const { root, file, backup } = makeWorkspace();
    fs.writeFileSync(backup, 'older-bak');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
    let tempRenames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        throw swapError;
      }
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true })).toThrow(swapError);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);
    expect(readAtomicFileSync(file, { repair: false })).toBe('older-bak');
  });

  it.each([
    { preserveExistingBackup: false, code: 'EOPNOTSUPP' },
    { preserveExistingBackup: true, code: 'ENOTSUP' },
  ] as const)(
    'preserves intact backup without rename or exclusive-copy fallback when hardlink is unsupported (preserveExistingBackup: $preserveExistingBackup, code: $code)',
    ({ preserveExistingBackup, code }) => {
      const { root, file, backup } = makeWorkspace('latest-main');
      if (preserveExistingBackup) fs.writeFileSync(backup, 'older-bak');
      const realRename = fs.renameSync;
      const realOpen = fs.openSync;
      const swapError = Object.assign(new Error('swap enospc'), { code: 'ENOSPC' });
      let tempRenames = 0;
      const rollbackRenameTargets: string[] = [];
      const mainOpenCalls: unknown[] = [];

      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file) {
          tempRenames += 1;
          if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          throw swapError;
        }
        if ((String(from) === backup || String(from).endsWith('.prev')) && String(to) === file) {
          rollbackRenameTargets.push(String(from));
        }
        return realRename(from, to);
      });
      vi.spyOn(fs, 'linkSync').mockImplementation(() => {
        throw Object.assign(new Error('hardlink unsupported'), { code });
      });
      vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
        if (String(target) === file) mainOpenCalls.push(flags);
        return realOpen(target, flags, mode);
      });

      expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup })).toThrow(swapError);
      expect(rollbackRenameTargets).toEqual([]);
      expect(mainOpenCalls).toEqual([]);
      expect(fs.existsSync(file)).toBe(false);
      expect(listTmpFiles(root)).toEqual([]);
      if (preserveExistingBackup) {
        expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
        const prevFiles = listPrevFiles(root);
        expect(prevFiles).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, prevFiles[0]!), 'utf8')).toBe('latest-main');
      } else {
        expect(fs.readFileSync(backup, 'utf8')).toBe('latest-main');
        expect(listPrevFiles(root)).toEqual([]);
      }
    },
  );

  it('refuses to link or delete a replaced backup file whose identity changed before rollback', () => {
    const { root, file, backup } = makeWorkspace('old-main');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
    let tempRenames = 0;
    const linkSpy = vi.spyOn(fs, 'linkSync');
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        const replacement = `${backup}.other`;
        fs.writeFileSync(replacement, 'competitor-bak');
        realRename(replacement, backup);
        throw swapError;
      }
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new')).toThrow(swapError);
    expect(linkSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe('competitor-bak');
    expect(listTmpFiles(root)).toEqual([]);
  });

  it.each(['source', 'target'] as const)(
    'does not unlink rollback source when %s identity changes immediately after linkSync',
    (mutatedSide) => {
      const { root, file, backup } = makeWorkspace('old-main');
      const realRename = fs.renameSync;
      const realLink = fs.linkSync;
      const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
      let tempRenames = 0;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file) {
          tempRenames += 1;
          if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          throw swapError;
        }
        return realRename(from, to);
      });
      vi.spyOn(fs, 'linkSync').mockImplementation((existingPath, newPath) => {
        realLink(existingPath, newPath);
        const swapped = path.join(root, 'swapped.tmp-file');
        fs.writeFileSync(swapped, `swapped-${mutatedSide}`);
        realRename(swapped, mutatedSide === 'source' ? String(existingPath) : String(newPath));
      });

      expect(() => atomicWriteFileSync(file, 'writer-new')).toThrow(swapError);
      if (mutatedSide === 'source') {
        expect(fs.readFileSync(file, 'utf8')).toBe('old-main');
        expect(fs.readFileSync(backup, 'utf8')).toBe('swapped-source');
      } else {
        expect(fs.readFileSync(file, 'utf8')).toBe('swapped-target');
        expect(fs.readFileSync(backup, 'utf8')).toBe('old-main');
      }
      expect(listTmpFiles(root)).toEqual([]);
    },
  );

  it('cleans up unchanged .prev and .bak on successful swap and spares swapped-in files', () => {
    const clean = makeWorkspace('latest-main');
    fs.writeFileSync(clean.backup, 'older-bak');
    const realRename = fs.renameSync;
    let firstSwap = true;
    const spy1 = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === clean.file && firstSwap) {
        firstSwap = false;
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      }
      return realRename(from, to);
    });
    atomicWriteFileSync(clean.file, 'published-new', { preserveExistingBackup: true });
    spy1.mockRestore();
    expect(fs.readFileSync(clean.file, 'utf8')).toBe('published-new');
    expect(fs.existsSync(clean.backup)).toBe(false);
    expect(listPrevFiles(clean.root)).toEqual([]);
    expect(listTmpFiles(clean.root)).toEqual([]);

    const swapped = makeWorkspace('latest-main');
    fs.writeFileSync(swapped.backup, 'older-bak');
    let firstSwap2 = true;
    let capturedPrev = '';
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === swapped.file) {
        if (firstSwap2) {
          firstSwap2 = false;
          throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        }
        realRename(from, to);
        const freshBak = path.join(swapped.root, 'fresh-bak');
        fs.writeFileSync(freshBak, 'swapped-in-bak');
        realRename(freshBak, swapped.backup);
        if (capturedPrev) {
          const freshPrev = path.join(swapped.root, 'fresh-prev');
          fs.writeFileSync(freshPrev, 'swapped-in-prev');
          realRename(freshPrev, capturedPrev);
        }
        return;
      }
      if (String(from) === swapped.file && String(to).endsWith('.prev')) {
        capturedPrev = String(to);
      }
      return realRename(from, to);
    });

    atomicWriteFileSync(swapped.file, 'published-new', { preserveExistingBackup: true });
    expect(fs.readFileSync(swapped.file, 'utf8')).toBe('published-new');
    expect(fs.readFileSync(swapped.backup, 'utf8')).toBe('swapped-in-bak');
    expect(fs.readFileSync(capturedPrev, 'utf8')).toBe('swapped-in-prev');
    expect(listTmpFiles(swapped.root)).toEqual([]);
  });

  it('restores cleanly via hardlink when normal rollback succeeds with no competitor', () => {
    const { root, file, backup } = makeWorkspace('old-main');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
    let tempRenames = 0;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        throw swapError;
      }
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new')).toThrow(swapError);
    expect(fs.readFileSync(file, 'utf8')).toBe('old-main');
    expect(fs.existsSync(backup)).toBe(false);
    expect(listTmpFiles(root)).toEqual([]);
    expect(listPrevFiles(root)).toEqual([]);
  });

  it.each(['EPERM', 'EEXIST'] as const)(
    'propagates one-shot %s thrown by beforeWrite without entering the swap fallback',
    (hookCode) => {
      const { root, file, backup } = makeWorkspace('old-main');
      const hookErr = Object.assign(new Error(`hook ${hookCode}`), { code: hookCode });
      let calls = 0;
      let threwOnce = false;
      const renameSpy = vi.spyOn(fs, 'renameSync');
      const beforeWrite = () => {
        calls += 1;
        if (calls === 3 && !threwOnce) {
          threwOnce = true;
          throw hookErr;
        }
      };

      expect(() => atomicWriteFileSync(file, 'writer-new', { beforeWrite })).toThrow(hookErr);
      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe('old-main');
      expect(fs.existsSync(backup)).toBe(false);
      expect(listPrevFiles(root)).toEqual([]);
      expect(listTmpFiles(root)).toEqual([]);

      atomicWriteFileSync(file, 'writer-new', { beforeWrite });
      expect(fs.readFileSync(file, 'utf8')).toBe('writer-new');
    },
  );

  it('propagates one-shot ENOENT thrown by beforeWrite in preserveExistingBackup instead of treating main as absent', () => {
    const { root, file, backup } = makeWorkspace('latest-main');
    fs.writeFileSync(backup, 'older-bak');
    const hookErr = Object.assign(new Error('hook enoent'), { code: 'ENOENT' });
    const realRename = fs.renameSync;
    let firstTempRename = true;
    let calls = 0;
    let threwOnce = false;
    let tempRenameAttempts = 0;

    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenameAttempts += 1;
        if (firstTempRename) {
          firstTempRename = false;
          throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        }
      }
      return realRename(from, to);
    });

    const beforeWrite = () => {
      calls += 1;
      if (calls === 4 && !threwOnce) {
        threwOnce = true;
        throw hookErr;
      }
    };

    expect(() =>
      atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true, beforeWrite }),
    ).toThrow(hookErr);
    expect(tempRenameAttempts).toBe(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('latest-main');
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);

    atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true, beforeWrite });
    expect(fs.readFileSync(file, 'utf8')).toBe('writer-new');
    expect(fs.existsSync(backup)).toBe(false);
  });

  it('rejects a real non-empty directory target in preserveExistingBackup mode while keeping directory and .bak intact', () => {
    const { root, file, backup } = makeWorkspace();
    fs.mkdirSync(file);
    const child = path.join(file, 'child');
    fs.writeFileSync(child, 'keep-child');
    fs.writeFileSync(backup, 'older-bak');

    let caught: unknown;
    try {
      atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(['EISDIR', 'EPERM', 'EACCES', 'ERR_FS_EISDIR']).toContain((caught as NodeJS.ErrnoException).code);
    expect(fs.lstatSync(file, { bigint: true }).isDirectory()).toBe(true);
    expect(fs.readFileSync(child, 'utf8')).toBe('keep-child');
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);
  });

  it.each([true, false] as const)(
    'throws EISDIR without moving a non-empty directory when initial rename fails with EPERM (preserveExistingBackup: %s)',
    (preserveExistingBackup) => {
      const { root, file, backup } = makeWorkspace();
      fs.mkdirSync(file);
      const child = path.join(file, 'child');
      fs.writeFileSync(child, 'keep-child');
      if (preserveExistingBackup) fs.writeFileSync(backup, 'older-bak');
      const realRename = fs.renameSync;
      const moveAttempts: string[] = [];
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file) {
          throw Object.assign(new Error('windows dir eperm'), { code: 'EPERM' });
        }
        if (String(from) === file) moveAttempts.push(String(to));
        return realRename(from, to);
      });

      let caught: unknown;
      try {
        atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup });
      } catch (error) {
        caught = error;
      }
      expect((caught as NodeJS.ErrnoException)?.code).toBe('EISDIR');
      expect(moveAttempts).toEqual([]);
      expect(fs.lstatSync(file, { bigint: true }).isDirectory()).toBe(true);
      expect(fs.readFileSync(child, 'utf8')).toBe('keep-child');
      if (preserveExistingBackup) {
        expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
      } else {
        expect(fs.existsSync(backup)).toBe(false);
      }
      expect(listPrevFiles(root)).toEqual([]);
      expect(listTmpFiles(root)).toEqual([]);
    },
  );

  it.each([true, false] as const)(
    'stops without moving main when pre-move lstatSync throws EIO after EPERM (preserveExistingBackup: %s)',
    (preserveExistingBackup) => {
      const { root, file, backup } = makeWorkspace('latest-main');
      if (preserveExistingBackup) fs.writeFileSync(backup, 'older-bak');
      const realRename = fs.renameSync;
      const realLstat = fs.lstatSync;
      const lstatEio = Object.assign(new Error('pre-move lstat eio'), { code: 'EIO' });
      const moveAttempts: string[] = [];
      let failMainLstat = false;

      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file) {
          failMainLstat = true;
          throw Object.assign(new Error('first eperm'), { code: 'EPERM' });
        }
        if (String(from) === file) moveAttempts.push(String(to));
        return realRename(from, to);
      });
      vi.spyOn(fs, 'lstatSync').mockImplementation((target, options) => {
        if (failMainLstat && String(target) === file) {
          failMainLstat = false;
          throw lstatEio;
        }
        return realLstat(target, options as never);
      });

      let caught: unknown;
      try {
        atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(lstatEio);
      expect(moveAttempts).toEqual([]);
      expect(fs.readFileSync(file, 'utf8')).toBe('latest-main');
      if (preserveExistingBackup) {
        expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
      } else {
        expect(fs.existsSync(backup)).toBe(false);
      }
      expect(listPrevFiles(root)).toEqual([]);
      expect(listTmpFiles(root)).toEqual([]);
    },
  );

  it.each([true, false] as const)(
    'rethrows the exact original swapError object when rollback linkSync error has a throwing code getter (preserveExistingBackup: %s)',
    (preserveExistingBackup) => {
      const { root, file, backup } = makeWorkspace('latest-main');
      if (preserveExistingBackup) fs.writeFileSync(backup, 'older-bak');
      const realRename = fs.renameSync;
      const swapError = Object.assign(new Error('original swap enospc'), { code: 'ENOSPC' });
      let tempRenames = 0;

      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file) {
          tempRenames += 1;
          if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          throw swapError;
        }
        return realRename(from, to);
      });
      vi.spyOn(fs, 'linkSync').mockImplementation(() => {
        const hostileError = new Error('link failed with hostile getter');
        Object.defineProperty(hostileError, 'code', {
          get() {
            throw new Error('code getter exploded');
          },
        });
        throw hostileError;
      });

      let caught: unknown;
      try {
        atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(swapError);
      expect(fs.existsSync(file)).toBe(false);
      expect(listTmpFiles(root)).toEqual([]);
      if (preserveExistingBackup) {
        expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
        const prevFiles = listPrevFiles(root);
        expect(prevFiles).toHaveLength(1);
        expect(fs.readFileSync(path.join(root, prevFiles[0]!), 'utf8')).toBe('latest-main');
      } else {
        expect(fs.readFileSync(backup, 'utf8')).toBe('latest-main');
        expect(listPrevFiles(root)).toEqual([]);
      }
    },
  );

  it.each([true, false] as const)(
    'stops moving and keeps the swapped-in regular file when EBUSY retry sees a different dev/ino (preserveExistingBackup: %s)',
    (preserveExistingBackup) => {
      const { root, file, backup } = makeWorkspace('original-main');
      if (preserveExistingBackup) fs.writeFileSync(backup, 'older-bak');
      const realRename = fs.renameSync;
      let firstTempRename = true;
      let moveCalls = 0;

      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(from).endsWith('.tmp') && String(to) === file && firstTempRename) {
          firstTempRename = false;
          throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        }
        if (String(from) === file) {
          moveCalls += 1;
          if (moveCalls === 1) {
            const replacement = path.join(root, 'competitor.new');
            fs.writeFileSync(replacement, 'competitor-swapped');
            realRename(replacement, file);
            throw Object.assign(new Error('busy move'), { code: 'EBUSY' });
          }
        }
        return realRename(from, to);
      });

      expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup })).toThrow();
      expect(moveCalls).toBe(1);
      expect(fs.readFileSync(file, 'utf8')).toBe('competitor-swapped');
      if (preserveExistingBackup) {
        expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
      } else {
        expect(fs.existsSync(backup)).toBe(false);
      }
      expect(listPrevFiles(root)).toEqual([]);
      expect(listTmpFiles(root)).toEqual([]);
    },
  );

  it('stops instead of skipping move when preserveExistingBackup main file disappears after initial lstat confirmed existence', () => {
    const { root, file, backup } = makeWorkspace('latest-main');
    fs.writeFileSync(backup, 'older-bak');
    const realRename = fs.renameSync;
    let tempRenames = 0;

    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      }
      if (String(from) === file && String(to).endsWith('.prev')) {
        fs.unlinkSync(file);
        return realRename(from, to);
      }
      return realRename(from, to);
    });

    let caught: unknown;
    try {
      atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true });
    } catch (error) {
      caught = error;
    }
    expect((caught as NodeJS.ErrnoException)?.code).toBe('ENOENT');
    expect(tempRenames).toBe(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);
  });

  it('skips calling move renameSync when preserveExistingBackup initial lstat confirms main is missing', () => {
    const { root, file, backup } = makeWorkspace();
    fs.writeFileSync(backup, 'older-bak');
    const realRename = fs.renameSync;
    const swapError = Object.assign(new Error('swap failed'), { code: 'ENOSPC' });
    const moveAttempts: string[] = [];
    let tempRenames = 0;

    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.tmp') && String(to) === file) {
        tempRenames += 1;
        if (tempRenames === 1) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
        throw swapError;
      }
      if (String(from) === file) moveAttempts.push(String(to));
      return realRename(from, to);
    });

    expect(() => atomicWriteFileSync(file, 'writer-new', { preserveExistingBackup: true })).toThrow(swapError);
    expect(moveAttempts).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe('older-bak');
    expect(listPrevFiles(root)).toEqual([]);
    expect(listTmpFiles(root)).toEqual([]);
  });
});
