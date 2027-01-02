import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { revealRemoteProgramCopy } from '../remoteProgramCopy';

let base: string;
let cacheRoot: string;
const showItemInFolder = vi.fn();

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-program-')));
  cacheRoot = path.join(base, 'remote-file-cache');
  await fs.mkdir(cacheRoot);
  showItemInFolder.mockReset();
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

async function file(...segments: string[]): Promise<string> {
  const target = path.join(base, ...segments);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, 'plain text');
  return target;
}

function attempt(
  target: string,
  options: Partial<Parameters<typeof revealRemoteProgramCopy>[2]> = {},
  root = cacheRoot,
) {
  return revealRemoteProgramCopy(target, root, {
    requestIsCurrent: () => true,
    showItemInFolder,
    ...options,
  });
}

describe('revealRemoteProgramCopy', () => {
  it.each(['setup.exe', 'build.py', 'start.terminal', 'image.iso'])(
    'shows the fetched copy of %s in its folder',
    async (name) => {
      const target = await file('remote-file-cache', name);
      await expect(attempt(target)).resolves.toEqual({ success: true, revealed: true });
      expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(target);
    },
  );

  it.each(['report.pdf', 'photo.png', 'notes.docx', 'archive.zip', 'data.bin'])(
    'leaves the fetched copy of %s to the normal open flow',
    async (name) => {
      await expect(attempt(await file('remote-file-cache', name))).resolves.toBeNull();
      expect(showItemInFolder).not.toHaveBeenCalled();
    },
  );

  it.each(['workdir', 'remote-file-cache-notes'])('leaves local programs in %s alone', async (directory) => {
    await expect(attempt(await file(directory, 'build.py'))).resolves.toBeNull();
    await expect(attempt(path.join(base, directory))).resolves.toBeNull();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('leaves the cache directory itself and missing local files alone', async () => {
    await expect(attempt(cacheRoot)).resolves.toBeNull();
    await expect(attempt(path.join(base, 'missing.exe'))).resolves.toBeNull();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('follows links to the folder and the cache root', async () => {
    const target = await file('remote-file-cache', 'setup.exe');
    const directoryLink = path.join(base, 'linked');
    await fs.symlink(cacheRoot, directoryLink, 'junction');
    await expect(attempt(path.join(directoryLink, 'setup.exe'))).resolves.toMatchObject({ revealed: true });
    await expect(attempt(target, {}, directoryLink)).resolves.toMatchObject({ revealed: true });
    expect(showItemInFolder.mock.calls).toEqual([[target], [target]]);
  });

  it('follows a link to the copy itself', async (context) => {
    const target = await file('remote-file-cache', 'setup.exe');
    const fileLink = path.join(base, 'report.pdf');
    try {
      await fs.symlink(target, fileLink, 'file');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      context.skip();
      return;
    }
    await expect(attempt(fileLink)).resolves.toMatchObject({ revealed: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(target);
  });

  it('resolves parent segments before comparing folders', async () => {
    const target = await file('remote-file-cache', 'setup.exe');
    const indirect = `${base}${path.sep}other${path.sep}..${path.sep}remote-file-cache${path.sep}setup.exe`;
    await expect(attempt(indirect)).resolves.toMatchObject({ revealed: true });
    const outside = `${cacheRoot}${path.sep}..${path.sep}setup.exe`;
    await file('setup.exe');
    await expect(attempt(outside)).resolves.toBeNull();
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(target);
  });

  it.each([
    'C:\\Users\\Ana\\remote-file-cache\\setup.exe.',
    'C:\\Users\\Ana\\remote-file-cache\\setup.exe. ',
    'C:\\Users\\Ana\\remote-file-cache.\\setup.exe',
    'c:\\USERS\\ana\\REMOTE-FILE-CACHE\\SETUP.EXE',
    '\\\\?\\C:\\Users\\Ana\\remote-file-cache\\setup.exe',
    'C:/Users/Ana/remote-file-cache/setup.exe',
  ])('recognizes the Windows spelling %s', async (target) => {
    const realpath = vi.fn(async (value: string) => {
      if (/[. ](?:\\|$)/.test(value)) throw new Error('ENOENT');
      return value;
    });
    await expect(attempt(target, { platform: 'win32', realpath }, 'C:\\Users\\Ana\\remote-file-cache'))
      .resolves.toEqual({ success: true, revealed: true });
    expect(showItemInFolder).toHaveBeenCalledOnce();
    expect(showItemInFolder.mock.calls[0][0]).toMatch(/setup\.exe$/i);
  });

  it('ignores letter case on macOS and keeps it on Linux', async () => {
    const realpath = async (value: string) => value;
    const target = '/Users/ana/Remote-File-Cache/setup.exe';
    const root = '/Users/ana/remote-file-cache';
    await expect(attempt(target, { platform: 'darwin', realpath }, root)).resolves.toMatchObject({ revealed: true });
    await expect(attempt(target, { platform: 'linux', realpath }, root)).resolves.toBeNull();
  });

  it('still recognizes the copy when its real path cannot be read', async () => {
    const realpath = async () => { throw new Error('EACCES'); };
    const target = path.join(cacheRoot, 'setup.exe');
    await expect(attempt(target, { realpath })).resolves.toMatchObject({ revealed: true });
    expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith(target);
  });

  it('does nothing visible after the app session changed', async () => {
    const target = await file('remote-file-cache', 'setup.exe');
    await expect(attempt(target, { requestIsCurrent: () => false }))
      .resolves.toEqual({ success: false, error: 'App session changed' });
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});
