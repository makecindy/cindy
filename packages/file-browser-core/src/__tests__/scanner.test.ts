import { promises as fsPromises } from 'node:fs';
import {
  chmod,
  chown,
  lstat,
  mkdir,
  mkdtemp,
  readFile as fsReadFile,
  readdir as fsReaddir,
  realpath,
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
  XDT_TMP_SUFFIX,
  createFile,
  createFolder,
  deleteEntry,
  readFile,
  renameEntry,
  statEntry,
  writeFile,
  writeFileBytes,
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

describe('file-browser scanner text encodings', () => {
  const MAX_BYTES = 2 * 1024 * 1024;

  async function withFile(bytes: Uint8Array, run: (root: string, file: string) => Promise<void>) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    const file = path.join(root, 'note.txt');
    try {
      await fsWriteFile(file, bytes);
      await run(root, file);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    ['GBK', Buffer.from('c4e3bac3cac0bde70a61626364650a', 'hex')],
    ['Big5', Buffer.from('a741a66ea540acc90a', 'hex')],
    ['Latin-1', Buffer.from('café crème\n', 'latin1')],
    ['Latin-1 past the binary probe', Buffer.concat([Buffer.alloc(8192, 'a'), Buffer.from([0xe9])])],
    ['UTF-8 cut inside a character', Buffer.from('你好').subarray(0, 5)],
  ])('marks %s text and refuses to overwrite it', async (_name, bytes) => {
    await withFile(bytes, async (root, file) => {
      const read = await readFile(root, 'note.txt');
      expect(read).toMatchObject({ notUtf8: true, truncated: false });
      await expect(writeFile(root, 'note.txt', `${read.content}x`)).rejects.toThrow('FILE_NOT_UTF8');
      expect((await fsReadFile(file)).equals(bytes)).toBe(true);
      expect(await fsReaddir(root)).toEqual(['note.txt']);
    });
  });

  it.each([
    ['plain UTF-8', '你好 café 😀\r\n'],
    ['UTF-8 with a BOM', '\uFEFF你好\n'],
    ['a literal replacement character', 'a\uFFFDb\n'],
    ['an empty file', ''],
  ])('round-trips %s byte for byte', async (_name, text) => {
    await withFile(Buffer.from(text), async (root, file) => {
      const read = await readFile(root, 'note.txt');
      expect(read).toMatchObject({ content: text, notUtf8: false });
      await writeFile(root, 'note.txt', `${read.content}x`);
      expect((await fsReadFile(file)).equals(Buffer.from(`${text}x`))).toBe(true);
    });
  });

  it.each([1, 2, 3])('accepts UTF-8 whose character is cut after %i bytes at the read limit', async (kept) => {
    const head = 'a'.repeat(MAX_BYTES - kept);
    await withFile(Buffer.from(`${head}😀tail`), async (root) => {
      const read = await readFile(root, 'note.txt');
      expect(read).toMatchObject({ truncated: true, notUtf8: false });
      expect(read.content === head).toBe(true);
    });
  });

  it('still marks other encodings when the read is truncated', async () => {
    const bytes = Buffer.concat([Buffer.from('c4e3bac3', 'hex'), Buffer.alloc(MAX_BYTES, 'a')]);
    await withFile(bytes, async (root) => {
      expect(await readFile(root, 'note.txt')).toMatchObject({ truncated: true, notUtf8: true });
    });
  });
});

describe.skipIf(process.platform === 'win32')('file-browser scanner saved file permissions', () => {
  const permissions = async (file: string) => (await fsStat(file)).mode & 0o777;

  async function withStagedModes(run: (root: string, createdModes: number[]) => Promise<void>, extraUmask = 0) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    const createdModes: number[] = [];
    const openFile = fsPromises.open.bind(fsPromises);
    const open = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, flags, mode) => {
      const staged = String(file).endsWith('.xdt-tmp');
      const handle = await openFile(file, flags, staged ? Number(mode ?? 0o666) & ~extraUmask : mode);
      if (staged) createdModes.push((await handle.stat()).mode & 0o777);
      return handle;
    });
    try {
      await run(root, createdModes);
    } finally {
      open.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    ['the current umask', 0], ['a simulated 077 umask', 0o077],
  ])('keeps the original permissions and stages no wider than safe ones (%s)', async (_name, extraUmask) => {
    const umask = process.umask() | extraUmask;
    await withStagedModes(async (root, createdModes) => {
      const originals: [string, number, number][] = [
        ['run.sh', 0o755, 0o755], ['.env', 0o600, 0o600], ['team.env', 0o640, 0o600],
        ['shared.txt', 0o664, 0o644], ['locked.txt', 0o444, 0o444], ['no-group.txt', 0o604, 0o600],
      ];
      for (const [name, mode, stagedMode] of originals) {
        const file = path.join(root, name);
        await fsWriteFile(file, 'old');
        await chmod(file, mode);
        await writeFile(root, name, 'edited');
        expect(await permissions(file), name).toBe(mode);
        await writeFileBytes(root, name, Buffer.from('bytes'), async () => {});
        expect(await permissions(file), name).toBe(mode);
        expect(await fsReadFile(file, 'utf8')).toBe('bytes');
        expect(createdModes.splice(0), name).toEqual([stagedMode & ~umask, stagedMode & ~umask]);
      }
      await writeFileBytes(root, 'new.txt', Buffer.from('new'), async () => {});
      expect(await permissions(path.join(root, 'new.txt'))).toBe(0o666 & ~umask);
    }, extraUmask);
  });

  describe.each([
    { permitted: 'owner and group', uid: true, gid: true },
    { permitted: 'group only', uid: false, gid: true },
    { permitted: 'neither', uid: false, gid: false },
  ])('replacing a file owned by someone else when $permitted can be changed', ({ uid, gid }) => {
    it.each([
      ['600', '600'], ['640', '600'], ['664', '644'], ['755', '755'],
    ])('sets %s, or %s without the group, before writing content', async (originalMode, groupLostMode) => {
      const [mode, fallbackMode] = [parseInt(originalMode, 8), parseInt(groupLostMode, 8)];
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-')));
      const file = path.join(root, 'config');
      await fsWriteFile(file, 'old');
      const theirs = { uid: 7001, gid: 7002 };
      const mine = { uid: 8001, gid: 8002 };
      const steps: unknown[] = [];
      const stub = (target: 'stat' | 'lstat') => {
        const real = fsPromises[target].bind(fsPromises) as (...args: unknown[]) => Promise<object>;
        return vi.spyOn(fsPromises, target).mockImplementation((async (...args: unknown[]) =>
          Object.assign(await real(...args), args[0] === file ? theirs : {})) as never);
      };
      const openFile = fsPromises.open.bind(fsPromises);
      const spies = [stub('stat'), stub('lstat'), vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
        const handle = await openFile(...args);
        if (!String(args[0]).endsWith('.xdt-tmp')) return handle;
        let current = mine;
        const [stat, setMode, write] = [handle.stat.bind(handle), handle.chmod.bind(handle), handle.writeFile.bind(handle)];
        handle.stat = (async (options: never) => Object.assign(await stat(options), current)) as never;
        handle.chown = async (nextUid, nextGid) => {
          steps.push(['chown', nextUid, nextGid]);
          if ((nextUid !== current.uid && !uid) || (nextGid !== current.gid && !gid)) throw new Error('EPERM');
          current = { uid: nextUid, gid: nextGid };
        };
        handle.chmod = async (next) => { steps.push(['chmod', next]); await setMode(next); };
        handle.writeFile = async (...content) => { steps.push('write'); await write(...content); };
        return handle;
      })];
      const expectedSteps = [
        ['chown', theirs.uid, theirs.gid],
        ...(uid ? [] : [['chown', mine.uid, theirs.gid]]),
        ['chmod', gid ? mode : fallbackMode],
        'write',
      ];
      try {
        for (const save of [
          () => writeFile(root, 'config', 'edited'),
          () => writeFileBytes(root, 'config', Buffer.from('edited'), async () => {}),
        ]) {
          await chmod(file, mode);
          await save();
          expect(steps.splice(0)).toEqual(expectedSteps);
          expect(await permissions(file)).toBe(gid ? mode : fallbackMode);
          expect(await fsReadFile(file, 'utf8')).toBe('edited');
        }
      } finally {
        for (const spy of spies) spy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  const otherGroup = process.getgroups?.().find((gid) => gid !== process.getgid?.());
  it.skipIf(otherGroup === undefined)('keeps a supplementary group and its write access', async () => {
    await withStagedModes(async (root) => {
      const file = path.join(root, 'shared.txt');
      await fsWriteFile(file, 'old');
      await chown(file, process.getuid!(), otherGroup!);
      await chmod(file, 0o664);
      await writeFile(root, 'shared.txt', 'edited');
      expect((await fsStat(file)).gid).toBe(otherGroup);
      expect(await permissions(file)).toBe(0o664);
    });
  });

  it('still saves without widening a private file when permissions cannot be set', async () => {
    await withStagedModes(async (root) => {
      const file = path.join(root, '.env');
      await fsWriteFile(file, 'old', { mode: 0o600 });
      const probe = await fsPromises.open(file, 'r');
      const setMode = vi.spyOn(Object.getPrototypeOf(probe), 'chmod')
        .mockRejectedValue(Object.assign(new Error('not supported'), { code: 'ENOTSUP' }));
      await probe.close();
      try {
        await writeFile(root, '.env', 'edited');
        expect(await permissions(file)).toBe(0o600);
        expect(setMode).toHaveBeenCalledOnce();
      } finally {
        setMode.mockRestore();
      }
      expect(await fsReadFile(file, 'utf8')).toBe('edited');
    });
  });
});

describe('writeFile text encoding', () => {
  const gbkRows = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);

  it.each([
    ['a GBK file', Buffer.concat([Buffer.from('name\n'), gbkRows])],
    ['GBK bytes after the first 4 KiB', Buffer.concat([Buffer.from('name\n'.repeat(1_000)), gbkRows])],
  ])('keeps %s unchanged when the decoded text is edited and saved', async (_label, bytes) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'list.csv'), bytes);
      const opened = await readFile(root, 'list.csv');
      const error = await writeFile(root, 'list.csv', opened.content.replace('name', 'title'), opened.resolvedPath)
        .then(() => null, (reason: unknown) => reason);
      expect(await fsReadFile(path.join(root, 'list.csv'))).toEqual(bytes);
      expect(String(error)).toContain('FILE_NOT_UTF8');
      expect(await fsReaddir(root)).toEqual(['list.csv']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects saving when a file opened as UTF-8 is replaced by non-UTF-8 bytes before save', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      const file = path.join(root, 'list.csv');
      await fsWriteFile(file, 'name\n');
      const opened = await readFile(root, 'list.csv');
      const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
      await fsWriteFile(file, gbk);
      const error = await writeFile(root, 'list.csv', `${opened.content}edited\n`, opened.resolvedPath)
        .then(() => null, (reason: unknown) => reason);
      expect(await fsReadFile(file)).toEqual(gbk);
      expect(String(error)).toContain('FILE_NOT_UTF8');
      expect(await fsReaddir(root)).toEqual(['list.csv']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['UTF-8 with a BOM', '\ufeff中文\n'],
    ['an empty file', ''],
  ])('still saves %s', async (_label, original) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-'));
    try {
      await fsWriteFile(path.join(root, 'note.txt'), original);
      const opened = await readFile(root, 'note.txt');
      await writeFile(root, 'note.txt', `${opened.content}新增\n`, opened.resolvedPath);
      expect(await fsReadFile(path.join(root, 'note.txt'))).toEqual(Buffer.from(`${original}新增\n`));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses a fixed-length temp basename in the same directory when saving long multi-byte filenames', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'xdt-file-browser-')));
    const longName = `${'报'.repeat(80)}.txt`;
    expect(Buffer.byteLength(longName, 'utf8')).toBe(244);
    const stagedPaths: string[] = [];
    const openFile = fsPromises.open.bind(fsPromises);
    const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation(async (file, flags, mode) => {
      const filePath = String(file);
      if (filePath.endsWith(XDT_TMP_SUFFIX)) stagedPaths.push(filePath);
      return openFile(file, flags, mode);
    });
    try {
      await writeFileBytes(root, longName, Buffer.from('v1', 'utf8'), async () => {});
      await writeFileBytes(root, longName, Buffer.from('v2', 'utf8'), async () => {});
      await writeFile(root, longName, 'v3');
      let checks = 0;
      await expect(
        writeFileBytes(root, longName, Buffer.from('abort', 'utf8'), async () => {
          checks += 1;
          if (checks === 3) throw new Error('ABORTED');
        }),
      ).rejects.toThrow('ABORTED');

      expect(stagedPaths).toHaveLength(4);
      for (const staged of stagedPaths) {
        expect(path.dirname(staged)).toBe(root);
        const base = path.basename(staged);
        expect(base.endsWith(XDT_TMP_SUFFIX)).toBe(true);
        expect(Buffer.byteLength(base, 'utf8')).toBeLessThanOrEqual(64);
      }
      expect(await fsReadFile(path.join(root, longName), 'utf8')).toBe('v3');
      expect((await fsReaddir(root)).filter((name) => name.endsWith(XDT_TMP_SUFFIX))).toEqual([]);
    } finally {
      openSpy.mockRestore();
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
