import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AtomicBackupUnrecoverableError,
  atomicWriteFileSync,
  readAtomicFileSync,
  writeExclusiveFilesSync,
} from '../atomicWriteFile';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeFile(contents = 'old'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-atomic-write-'));
  roots.push(root);
  const file = path.join(root, 'state.json');
  fs.writeFileSync(file, contents);
  return file;
}

describe('atomicWriteFileSync', () => {
  it('writes new contents replacing the existing file', () => {
    const file = makeFile();
    atomicWriteFileSync(file, 'new');
    expect(fs.readFileSync(file, 'utf8')).toBe('new');
    const dir = path.dirname(file);
    expect(fs.readdirSync(dir).filter((n) => n !== 'state.json')).toEqual([]);
  });

  it('creates the parent directory when missing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-atomic-write-'));
    roots.push(root);
    const file = path.join(root, 'nested', 'deep', 'state.json');
    atomicWriteFileSync(file, 'created');
    expect(fs.readFileSync(file, 'utf8')).toBe('created');
  });

  it('restores a missing main file from .bak before writing', () => {
    const file = makeFile();
    fs.renameSync(file, `${file}.bak`);
    expect(fs.existsSync(file)).toBe(false);
    atomicWriteFileSync(file, 'next');
    expect(fs.readFileSync(file, 'utf8')).toBe('next');
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('clears a stale .bak from a previous failed write before writing', () => {
    const file = makeFile();
    fs.writeFileSync(`${file}.bak`, 'stale-backup');
    atomicWriteFileSync(file, 'fresh');
    expect(fs.readFileSync(file, 'utf8')).toBe('fresh');
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it.each(['temp-write', 'windows-swap'] as const)(
    'keeps the recoverable backup when the replacement fails at %s',
    (stage) => {
      const file = makeFile('corrupt-primary');
      const backup = `${file}.bak`;
      const oldVault = 'recoverable-vault';
      fs.writeFileSync(backup, oldVault);
      const diskFull = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      const writeFile = fs.writeFileSync;
      const rename = fs.renameSync;
      let tempRenames = 0;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
        if (stage === 'temp-write' && typeof target === 'number') throw diskFull;
        return writeFile(target, data, options);
      });
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (stage === 'windows-swap' && String(from).endsWith('.tmp') && to === file) {
          if (tempRenames++ === 0) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
          throw diskFull;
        }
        return rename(from, to);
      });
      try {
        expect(() => atomicWriteFileSync(file, 'new', { preserveExistingBackup: true })).toThrow(diskFull);
        const readableFile = fs.existsSync(backup) ? backup : file;
        expect(fs.readFileSync(readableFile, 'utf8')).toBe(oldVault);
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
      }
      atomicWriteFileSync(file, 'new', { preserveExistingBackup: fs.existsSync(backup) });
      expect(fs.readFileSync(file, 'utf8')).toBe('new');
      expect(fs.existsSync(backup)).toBe(false);
    },
  );

  it('retries a transient EBUSY rename (Windows AV/索引器持句柄)而非硬失败', () => {
    const file = makeFile('old');
    const realRename = fs.renameSync;
    let flaky = 2;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
      if (String(from).endsWith('.tmp') && flaky > 0) {
        flaky -= 1;
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return realRename(from as never, to as never);
    }) as typeof fs.renameSync);
    try {
      atomicWriteFileSync(file, 'new');
      expect(fs.readFileSync(file, 'utf8')).toBe('new');
    } finally {
      spy.mockRestore();
    }
  });

  it('已成功落位后清理 .bak 失败不把成功报成失败', () => {
    const file = makeFile('old');
    const realRename = fs.renameSync;
    let firstTmpRename = true;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
      if (String(from).endsWith('.tmp') && String(to) === file && firstTmpRename) {
        firstTmpRename = false;
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      }
      return realRename(from as never, to as never);
    }) as typeof fs.renameSync);
    const realRm = fs.rmSync;
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation(((target: string, opts?: fs.RmOptions) => {
      if (String(target) === `${file}.bak`) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return realRm(target as never, opts as never);
    }) as typeof fs.rmSync);
    try {
      expect(() => atomicWriteFileSync(file, 'new')).not.toThrow();
      expect(fs.readFileSync(file, 'utf8')).toBe('new');
    } finally {
      renameSpy.mockRestore();
      rmSpy.mockRestore();
    }
  });
});

describe('readAtomicFileSync', () => {
  it('returns the main file contents when present', () => {
    const file = makeFile('kept');
    expect(readAtomicFileSync(file)).toBe('kept');
  });

  it('returns null when neither the main file nor .bak exists', () => {
    const file = makeFile();
    fs.rmSync(file);
    expect(readAtomicFileSync(file)).toBeNull();
  });

  it('rethrows non-ENOENT read failures instead of reporting empty', () => {
    const file = makeFile('real-content');
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    });
    try {
      expect(() => readAtomicFileSync(file)).toThrow(/EBUSY/);
    } finally {
      spy.mockRestore();
    }
    fs.rmSync(file);
    expect(readAtomicFileSync(file)).toBeNull();
  });

  it('throws instead of reporting empty when the .bak cannot be restored', () => {
    const file = makeFile('only-snapshot');
    fs.renameSync(file, `${file}.bak`);
    const renameSync = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
      if (String(from) === `${file}.bak`) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return renameSync(from as never, to as never);
    }) as typeof fs.renameSync);
    try {
      expect(() => readAtomicFileSync(file)).toThrow(AtomicBackupUnrecoverableError);
      expect(() => atomicWriteFileSync(file, '{}')).toThrow(AtomicBackupUnrecoverableError);
      expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe('only-snapshot');
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('restores and reads .bak when the main file is missing', () => {
    const file = makeFile('only-snapshot');
    fs.renameSync(file, `${file}.bak`);
    expect(readAtomicFileSync(file)).toBe('only-snapshot');
    expect(fs.readFileSync(file, 'utf8')).toBe('only-snapshot');
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('avoids redundant existsSync checks on present files and duplicate reads on absent files', () => {
    const present = makeFile('fast-path');
    const absent = path.join(path.dirname(present), 'absent.json');
    const existsSpy = vi.spyOn(fs, 'existsSync');
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(readAtomicFileSync(present)).toBe('fast-path');
      expect(existsSpy).toHaveBeenCalledTimes(0);
      expect(readSpy).toHaveBeenCalledTimes(1);

      existsSpy.mockClear();
      readSpy.mockClear();
      expect(readAtomicFileSync(absent)).toBeNull();
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(existsSpy).toHaveBeenCalledTimes(1);
      expect(existsSpy).toHaveBeenCalledWith(`${absent}.bak`);
    } finally {
      existsSpy.mockRestore();
      readSpy.mockRestore();
    }
  });
});

describe('writeExclusiveFilesSync', () => {
  it('writes all entries exclusively with exact bytes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exclusive-write-'));
    roots.push(root);
    const first = path.join(root, 'a.corrupt');
    const second = path.join(root, 'a.corrupt.bak');

    writeExclusiveFilesSync([
      { filePath: second, contents: Buffer.from([0xff, 0x00, 0x41]) },
      { filePath: first, contents: Buffer.from('corrupt-body') },
    ]);

    expect(fs.readFileSync(second).equals(Buffer.from([0xff, 0x00, 0x41]))).toBe(true);
    expect(fs.readFileSync(first, 'utf8')).toBe('corrupt-body');
  });

  it('removes partial and earlier files when a write fails without touching pre-existing files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exclusive-write-'));
    roots.push(root);
    const existing = path.join(root, 'existing.corrupt');
    fs.writeFileSync(existing, 'keep-me');
    const first = path.join(root, 'first.bak');

    expect(() =>
      writeExclusiveFilesSync([
        { filePath: first, contents: Buffer.from('rolled-back') },
        { filePath: existing, contents: Buffer.from('must-not-overwrite') },
      ]),
    ).toThrow(/EEXIST/);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.readFileSync(existing, 'utf8')).toBe('keep-me');

    const second = path.join(root, 'second.corrupt');
    const writeFile = fs.writeFileSync;
    const diskFull = Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    let fdWrites = 0;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (typeof target === 'number' && ++fdWrites === 2) throw diskFull;
      return writeFile(target, data, options);
    });
    try {
      expect(() =>
        writeExclusiveFilesSync([
          { filePath: first, contents: Buffer.from('first-bytes') },
          { filePath: second, contents: Buffer.from('second-bytes') },
        ]),
      ).toThrow(diskFull);
    } finally {
      writeSpy.mockRestore();
    }
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(false);
  });
});
