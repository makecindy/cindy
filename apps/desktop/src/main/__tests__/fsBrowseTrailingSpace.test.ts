import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { listDir, mkdirP, statPath } from '../fsBrowse/core.js';

describe.skipIf(process.platform === 'win32')('project directory names ending in a space', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-fs-browse-space-')));
    mkdirSync(path.join(root, 'proj', 'inside-plain'), { recursive: true });
    mkdirSync(path.join(root, 'proj ', 'inside-spaced'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('opens the listed directory instead of its trimmed sibling', async () => {
    const listing = await listDir(root);
    const picked = listing.entries.find((entry) => entry.name === 'proj ');
    expect(picked?.path).toBe(path.join(root, 'proj '));

    const opened = await listDir(picked!.path);
    expect({ path: opened.resolvedPath, children: opened.entries.map((entry) => entry.name) }).toEqual({
      path: path.join(root, 'proj '),
      children: ['inside-spaced'],
    });
  });

  it('stats the selected directory instead of its trimmed sibling', async () => {
    const picked = path.join(root, 'proj ');
    expect(await statPath(picked)).toEqual({ kind: 'dir', resolvedPath: picked });
  });

  it('keeps the selected directory exact when a project picker asks for canonical paths', async () => {
    const picked = path.join(root, 'proj ');
    expect((await listDir(picked, { canonicalDirectory: true })).resolvedPath).toBe(picked);
    expect(await statPath(picked, true)).toEqual({ kind: 'dir', resolvedPath: picked });
  });

  it('recreates a removed directory under its exact name', async () => {
    const picked = path.join(root, 'gone ');
    expect(await statPath(picked)).toEqual({ kind: 'missing', resolvedPath: picked });
    expect(await mkdirP(picked)).toEqual({ resolvedPath: picked });
    expect([existsSync(picked), existsSync(path.join(root, 'gone'))]).toEqual([true, false]);
  });
});
