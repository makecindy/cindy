import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import { checkImportDirectory } from '../checkImportDirectory';

it('checks literal directory names, regular files and missing paths with the platform helper', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-import-'));
  const dir = path.join(root, "a [1] & 'quoted'");
  const file = path.join(root, 'note');
  const signal = new AbortController().signal;
  try {
    await mkdir(dir);
    await writeFile(file, 'fixture');
    expect(await checkImportDirectory(dir, signal)).toBe(true);
    expect(await checkImportDirectory(file, signal)).toBe(false);
    expect(await checkImportDirectory(path.join(dir, 'gone'), signal)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('settles an in-flight check on abort and skips checks that already have an aborted signal', async () => {
  const controller = new AbortController();
  const pending = checkImportDirectory(os.tmpdir(), controller.signal);
  controller.abort();
  expect(await pending).toBeNull();
  expect(await checkImportDirectory(os.tmpdir(), controller.signal)).toBeNull();
});
