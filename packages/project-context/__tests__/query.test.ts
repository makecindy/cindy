import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from '../src/config.js';
import { writeManifest } from '../src/manifest.js';

test('matches repo-relative query paths with leading dot segments and retains explicit matches', (t) => {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'pctx-query-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const globalConfig = path.join(cwd, 'empty.gitconfig');
  writeFileSync(globalConfig, '');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', ['init', '--quiet'], { cwd, env });
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const query = (files: string[], ...args: string[]) =>
    execFileSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), cli, 'query', '--files', files.join(','), ...args],
      { cwd, env, encoding: 'utf8' },
    ).trimEnd();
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
    assert.deepEqual(JSON.parse(query(files, '--format', 'json')), expected);
  }
  assert.equal(query(['./specific/doc.md']), 'explicit');
  const other = [
    './../outside/doc.md',
    './/outside/doc.md',
    '.\\C:\\outside\\doc.md',
    '.hidden/' + file,
  ];
  assert.equal(query(other), '');
});
