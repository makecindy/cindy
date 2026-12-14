import { promises as fsPromises } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile as fsReadFile,
  readdir as fsReaddir,
  rename as fsRename,
  rm,
  stat as fsStat,
  symlink,
  truncate as fsTruncate,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  createFile,
  createFolder,
  deleteEntry,
  readFile,
  renameEntry,
  statEntry,
  writeFile,
} from '../scanner';

async function makeSymlinkFixture(): Promise<
  | { kind: 'ready'; root: string; workdir: string; relPath: string }
  | { kind: 'skip'; root: string }
> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
  const workdir = path.join(root, 'workdir');
  const outside = path.join(root, 'outside.txt');
  const link = path.join(workdir, 'linked-outside.txt');
  await fsWriteFile(outside, 'secret outside workdir', 'utf8');
  await mkdir(workdir);
  try {
    await symlink(outside, link, 'file');
  } catch {
    return { kind: 'skip', root };
  }
  return { kind: 'ready', root, workdir, relPath: 'linked-outside.txt' };
}

describe('file-browser scanner symlink boundaries', () => {
  it('renames and deletes a directory link without changing the target directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await mkdir(path.join(root, 'target'));
      await fsWriteFile(path.join(root, 'target/note.md'), 'keep');
      await symlink(path.join(root, 'target'), path.join(root, 'alias'), 'junction');
      expect(await renameEntry(root, 'alias', 'renamed')).toMatchObject({
        relPath: 'renamed', type: 'directory', size: 0,
      });
      expect((await lstat(path.join(root, 'renamed'))).isSymbolicLink()).toBe(true);
      expect(await fsReadFile(path.join(root, 'target/note.md'), 'utf8')).toBe('keep');
      await deleteEntry(root, 'renamed');
      expect(await fsReaddir(root)).toEqual(['target']);
      expect(await fsReadFile(path.join(root, 'target/note.md'), 'utf8')).toBe('keep');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects saving a draft after its directory link changes target', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      for (const name of ['a', 'b']) {
        await mkdir(path.join(root, name));
        await fsWriteFile(path.join(root, name, 'note.md'), name);
      }
      await symlink(path.join(root, 'a'), path.join(root, 'alias'), 'junction');
      const original = await readFile(root, 'alias/note.md');
      await rm(path.join(root, 'alias'));
      await symlink(path.join(root, 'b'), path.join(root, 'alias'), 'junction');
      await expect(writeFile(root, 'alias/note.md', 'a edited', original.resolvedPath))
        .rejects.toThrow('FILE_TARGET_CHANGED');
      expect(await fsReadFile(path.join(root, 'a', 'note.md'), 'utf8')).toBe('a');
      expect(await fsReadFile(path.join(root, 'b', 'note.md'), 'utf8')).toBe('b');
      const fresh = await readFile(root, 'alias/note.md');
      await writeFile(root, 'alias/note.md', 'b edited', fresh.resolvedPath);
      expect(await fsReadFile(path.join(root, 'b', 'note.md'), 'utf8')).toBe('b edited');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects read/stat/write through a symlink that escapes the workdir', async () => {
    const fixture = await makeSymlinkFixture();
    try {
      if (fixture.kind === 'skip') return;

      await expect(readFile(fixture.workdir, fixture.relPath)).rejects.toThrow(
        /escapes workdir via symlink/,
      );
      await expect(statEntry(fixture.workdir, fixture.relPath)).rejects.toThrow(
        /escapes workdir via symlink/,
      );
      await expect(writeFile(fixture.workdir, fixture.relPath, 'overwrite')).rejects.toThrow(
        /escapes workdir via symlink/,
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('does not follow a pre-planted .xdt-tmp symlink when saving an in-workdir file', async () => {
    const fixture = await makeSymlinkFixture();
    try {
      if (fixture.kind === 'skip') return;
      const outside = path.join(fixture.root, 'outside.txt');
      const target = path.join(fixture.workdir, 'notes.txt');
      await fsWriteFile(target, 'original', 'utf8');
      await symlink(outside, `${target}.xdt-tmp`, 'file');

      await writeFile(fixture.workdir, 'notes.txt', 'edited');

      expect(await fsReadFile(outside, 'utf8')).toBe('secret outside workdir');
      expect(await fsReadFile(target, 'utf8')).toBe('edited');
      expect((await lstat(target)).isSymbolicLink()).toBe(false);
      expect((await fsReaddir(fixture.workdir)).filter((name) => name.endsWith('.xdt-tmp')))
        .toEqual(['notes.txt.xdt-tmp']);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects create operations when the parent directory is an escaping symlink', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    const workdir = path.join(root, 'workdir');
    const outside = path.join(root, 'outside-dir');
    const link = path.join(workdir, 'linked-outside');
    await mkdir(workdir);
    await mkdir(outside);
    try {
      try {
        await symlink(outside, link, 'dir');
      } catch {
        return;
      }

      await expect(createFile(workdir, 'linked-outside/new.txt')).rejects.toThrow(
        /escapes workdir via symlink/,
      );
      await expect(createFolder(workdir, 'linked-outside/new-dir')).rejects.toThrow(
        /escapes workdir via symlink/,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects rename and delete through a symlink that escapes the workdir', async () => {
    const fixture = await makeSymlinkFixture();
    try {
      if (fixture.kind === 'skip') return;

      await fsWriteFile(path.join(fixture.workdir, 'inside.txt'), 'inside', 'utf8');
      await expect(renameEntry(fixture.workdir, fixture.relPath, 'renamed.txt')).rejects.toThrow(
        /escapes workdir via symlink/,
      );
      await expect(deleteEntry(fixture.workdir, fixture.relPath)).rejects.toThrow(
        /escapes workdir via symlink/,
      );
      await expect(fsReadFile(path.join(fixture.root, 'outside.txt'), 'utf8')).resolves.toBe(
        'secret outside workdir',
      );
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});

describe('file-browser scanner path boundaries', () => {
  it('rejects absolute paths instead of silently resolving them workdir-relative', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await expect(readFile(root, '/etc/passwd')).rejects.toThrow(/absolute path not allowed/);
      await expect(statEntry(root, '/etc/passwd')).rejects.toThrow(/absolute path not allowed/);
      await expect(statEntry(root, '\\Windows\\system32')).rejects.toThrow(
        /absolute path not allowed/,
      );
      await expect(statEntry(root, 'C:\\Windows\\system32')).rejects.toThrow(
        /absolute path not allowed/,
      );
      await expect(readFile(root, 'C:/Windows/system32')).rejects.toThrow(
        /absolute path not allowed/,
      );
      await expect(statEntry(root, 'C:foo')).rejects.toThrow(/absolute path not allowed/);
      await expect(statEntry(root, 'C:')).rejects.toThrow(/absolute path not allowed/);
      await expect(readFile(root, 'c:bar')).rejects.toThrow(/absolute path not allowed/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects parent-traversal that escapes the workdir', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await expect(readFile(root, '../outside.txt')).rejects.toThrow(/escapes workdir/);
      await expect(statEntry(root, '../../etc/passwd')).rejects.toThrow(/escapes workdir/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still normalizes a leading "./" to a plain workdir-relative path', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'note.txt'), 'hi', 'utf8');
      const stat = await statEntry(root, './note.txt');
      expect(stat.relPath).toBe('note.txt');
      expect(stat.type).toBe('file');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('file-browser scanner case-only renames', () => {
  it('rejects a case-only rename when source and destination are different files', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const source = path.join(root, 'Foo.md');
      const destination = path.join(root, 'foo.md');
      await fsWriteFile(source, 'source', 'utf8');
      await fsWriteFile(destination, 'destination', 'utf8');
      const [sourceStat, destinationStat] = await Promise.all([fsStat(source), fsStat(destination)]);
      if (sourceStat.dev === destinationStat.dev && sourceStat.ino === destinationStat.ino) return;

      await expect(renameEntry(root, 'Foo.md', 'foo.md')).rejects.toThrow('目标已存在: foo.md');
      await expect(fsReadFile(source, 'utf8')).resolves.toBe('source');
      await expect(fsReadFile(destination, 'utf8')).resolves.toBe('destination');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('allows a genuine case-only rename when the host filesystem supports it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const probe = path.join(root, 'probe');
      const workdir = path.join(root, 'workdir');
      await mkdir(probe);
      await mkdir(workdir);
      await fsWriteFile(path.join(probe, 'Probe.md'), 'probe', 'utf8');
      try {
        await fsRename(path.join(probe, 'Probe.md'), path.join(probe, 'probe.md'));
      } catch {
        return;
      }

      await fsWriteFile(path.join(workdir, 'Foo.md'), 'source', 'utf8');
      await expect(renameEntry(workdir, 'Foo.md', 'foo.md')).resolves.toMatchObject({
        relPath: 'foo.md',
        type: 'file',
        size: 6,
      });
      await expect(fsReadFile(path.join(workdir, 'foo.md'), 'utf8')).resolves.toBe('source');
      await expect(fsReaddir(workdir)).resolves.toEqual(['foo.md']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('readFileChunk', () => {
  it('reassembles a file losslessly across chunk boundaries (binary, no zero-padding)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const size = 3 * 1024 + 137;
      const src = Buffer.alloc(size);
      for (let i = 0; i < size; i++) src[i] = (i * 31 + 7) % 256;
      await fsWriteFile(path.join(root, 'blob.bin'), src);

      const { readFileChunk } = await import('../scanner');
      const parts: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const chunk = await readFileChunk(root, 'blob.bin', offset, 1024);
        parts.push(chunk.data);
        offset += chunk.data.length;
        expect(chunk.size).toBe(size);
        if (chunk.eof) break;
        expect(chunk.data.length).toBeGreaterThan(0);
      }
      expect(offset).toBe(size);
      expect(Buffer.concat(parts).equals(src)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('clamps reads past EOF to empty data with eof=true', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'small.txt'), 'hello', 'utf8');
      const { readFileChunk } = await import('../scanner');
      const chunk = await readFileChunk(root, 'small.txt', 100, 1024);
      expect(chunk.data.length).toBe(0);
      expect(chunk.eof).toBe(true);
      expect(chunk.size).toBe(5);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

const MINIMAL_NUL_FREE_PDF = [
  '%PDF-1.4',
  '1 0 obj',
  '<< /Type /Catalog /Pages 2 0 R >>',
  'endobj',
  '2 0 obj',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  'endobj',
  '3 0 obj',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
  'endobj',
  'trailer',
  '<< /Root 1 0 R >>',
  '%%EOF',
  '',
].join('\n');

async function expectBinaryFileError(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code: 'BINARY_FILE' });
}

describe('readFile binary detection', () => {
  it('treats a NUL-free PDF as binary so the renderer can route it to PdfPreview', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      expect(MINIMAL_NUL_FREE_PDF.includes('\0')).toBe(false);
      await fsWriteFile(path.join(root, 'doc.pdf'), MINIMAL_NUL_FREE_PDF, 'latin1');
      await expectBinaryFileError(readFile(root, 'doc.pdf'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('classifies the issue #4158 repro PDF (no NUL in the first 4 KiB) as binary', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const fixture = await fsReadFile(path.join(__dirname, 'fixtures', 'nul-free.pdf'));
      expect(fixture.subarray(0, 4096).includes(0)).toBe(false);
      await fsWriteFile(path.join(root, 'repro.pdf'), fixture);
      await expectBinaryFileError(readFile(root, 'repro.pdf'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('detects the PDF header when a few junk bytes precede it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'junk.pdf'), `ï»¿\n${MINIMAL_NUL_FREE_PDF}`, 'latin1');
      await expectBinaryFileError(readFile(root, 'junk.pdf'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns only the available bytes when the file shrinks after stat', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    const file = path.join(root, 'notes.md');
    const realOpen = fsPromises.open.bind(fsPromises);
    const bytesRead: number[] = [];
    const open = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      await fsTruncate(file, 3);
      const handle = await realOpen(...args);
      const read = handle.read.bind(handle);
      handle.read = (async (buffer, offset, length, position) => {
        const result = await read(buffer, offset, length, position);
        bytesRead.push(result.bytesRead);
        return result;
      }) as typeof handle.read;
      return handle;
    });
    try {
      await fsWriteFile(file, 'abcdef', 'utf8');
      const result = await readFile(root, 'notes.md');
      expect(bytesRead).toEqual([3, 0]);
      expect(result.content).toBe('abc');
      expect(result.size).toBe(6);
      expect(result.truncated).toBe(false);
    } finally {
      open.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps reading a text file when the first read returns only part of it', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    const realOpen = fsPromises.open.bind(fsPromises);
    const open = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      const read = handle.read.bind(handle);
      handle.read = (async (buffer: Buffer, offset: number, length: number, position: number | null) => {
        const capped = Math.min(length, 3);
        return read(buffer, offset, capped, position);
      }) as typeof handle.read;
      return handle;
    });
    try {
      const notes = 'abcdef';
      await fsWriteFile(path.join(root, 'notes.md'), notes, 'utf8');
      const result = await readFile(root, 'notes.md');
      expect(result.content).toBe(notes);
      expect(result.truncated).toBe(false);
      expect(open).toHaveBeenCalled();
    } finally {
      open.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps a non-.pdf text file that quotes %PDF- in its first line as text', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const notes = `# PDF header\nEvery PDF starts with %PDF-1.x followed by objects.\n`;
      await fsWriteFile(path.join(root, 'notes.md'), notes, 'utf8');
      const result = await readFile(root, 'notes.md');
      expect(result.content).toBe(notes);
      await writeFile(root, 'notes.md', `${notes}edited\n`);
      expect(await fsReadFile(path.join(root, 'notes.md'), 'utf8')).toBe(`${notes}edited\n`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('matches the .pdf extension case-insensitively', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'SCAN.PDF'), MINIMAL_NUL_FREE_PDF, 'latin1');
      await expectBinaryFileError(readFile(root, 'SCAN.PDF'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('still returns a .pdf-named text file when the header lies past the 1 KiB window', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const notes = `${'# PDF notes\n'.repeat(120)}The header is %PDF-1.7 followed by objects.\n`;
      expect(notes.indexOf('%PDF-')).toBeGreaterThan(1024);
      await fsWriteFile(path.join(root, 'notes.pdf'), notes, 'utf8');
      const result = await readFile(root, 'notes.pdf');
      expect(result.content).toBe(notes);
      expect(result.truncated).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite a NUL-free PDF through the text editor path', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'doc.pdf'), MINIMAL_NUL_FREE_PDF, 'latin1');
      await expect(writeFile(root, 'doc.pdf', 'not a pdf anymore')).rejects.toThrow(/binary file/);
      expect(await fsReadFile(path.join(root, 'doc.pdf'), 'latin1')).toBe(MINIMAL_NUL_FREE_PDF);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('file-browser scanner builtin ignore tiers', () => {
  it('hides a freshly created build/ dir by default, shows it with showIgnoredDirs', async () => {
    const { loadIgnoreMatcher, listDir, __clearCacheForTesting } = await import('../index');
    __clearCacheForTesting();
    const workdir = await mkdtemp(path.join(os.tmpdir(), 'fb-builtin-'));
    try {
      await createFolder(workdir, 'build');
      await createFolder(workdir, 'src');

      const hiddenMatcher = await loadIgnoreMatcher(workdir, {
        hideMetaFiles: true,
        honorVcsIgnore: false,
      });
      const hidden = await listDir(workdir, '', hiddenMatcher, { docMode: false });
      expect(hidden.map((e) => e.name)).toEqual(['src']);

      const revealMatcher = await loadIgnoreMatcher(workdir, {
        hideMetaFiles: true,
        honorVcsIgnore: false,
        showIgnoredDirs: true,
      });
      const revealed = await listDir(workdir, '', revealMatcher, { docMode: false });
      expect(revealed.map((e) => e.name)).toEqual(['build', 'src']);
    } finally {
      await rm(workdir, { recursive: true, force: true });
    }
  });
});
