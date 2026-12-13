import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runQuery } from '../src/commands/query.js';
import { resolvePaths } from '../src/config.js';
import { writeManifest } from '../src/manifest.js';

vi.mock('../src/git.js', () => ({ findRepoRoot: async (cwd: string) => cwd }));

it('matches repo-relative query paths with leading dot segments and retains explicit matches', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pctx-query-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const { contextDir, manifestPath } = resolvePaths(cwd);
    writeManifest(manifestPath, [
      {
        id: 'math',
        type: 'module',
        path: 'modules/math.md',
        covers: ['packages/math/**'],
        stale: true,
        last_synced_commit: 'abc',
      },
      {
        id: 'explicit',
        type: 'concern',
        path: 'concerns/explicit.md',
        covers: ['[.]/specific/**', '[.][.]/outside/**', '/outside/**', 'C:/outside/**'],
        stale: false,
        last_synced_commit: 'abc',
      },
    ]);

    const file = 'packages/math/src/add.ts';
    const expected = {
      ids: ['math'],
      paths: [path.join(contextDir, 'modules', 'math.md')],
      stale: ['math'],
    };
    for (const files of [
      ['./' + file],
      ['.\\packages\\math\\src\\add.ts'],
      ['././' + file],
      ['./' + file, file],
    ]) {
      expect(await runQuery({ cwd, files, format: 'json' })).toEqual(expected);
    }
    expect((await runQuery({ cwd, files: ['./specific/doc.md'] })).ids).toEqual(['explicit']);
    const other = [
      './../outside/doc.md',
      './/outside/doc.md',
      '.\\C:\\outside\\doc.md',
      '.hidden/' + file,
    ];
    expect((await runQuery({ cwd, files: other })).ids).toEqual([]);
  } finally {
    log.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
  }
});
