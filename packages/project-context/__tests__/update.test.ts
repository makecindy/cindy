import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from '../src/config.js';
import { makeFrontmatter, readKnowledgeFile, writeKnowledgeFile } from '../src/knowledge.js';
import { readManifest, rebuildManifestFromDisk, writeManifest } from '../src/manifest.js';

test('update --check-only preserves knowledge files when all changes are ignored', (t) => {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'pctx-update-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const globalConfig = path.join(cwd, 'empty.gitconfig');
  writeFileSync(globalConfig, '');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: cwd,
    TMPDIR: cwd,
    TEMP: cwd,
    TMP: cwd,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', '--local', 'user.name', 'Project Context Test');
  git('config', '--local', 'user.email', 'pctx@example.invalid');
  git('commit', '--quiet', '--allow-empty', '-m', 'Baseline');

  const paths = resolvePaths(cwd);
  const modulePath = path.join(paths.modulesDir, 'math.md');
  const base = git('rev-parse', 'HEAD');
  writeKnowledgeFile(
    modulePath,
    makeFrontmatter({ id: 'math', type: 'module', covers: ['packages/math/**'], head: base }),
    '# Math\n',
  );
  writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
  writeFileSync(paths.tocPath, '# Previous TOC\n');
  writeFileSync(path.join(cwd, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  git('add', '--', 'pnpm-lock.yaml');
  git('commit', '--quiet', '-m', 'Add lockfile');
  const head = git('rev-parse', 'HEAD');

  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const update = (...args: string[]) =>
    execFileSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), cli, 'update', ...args],
      { cwd, env },
    );
  const files = [modulePath, paths.manifestPath, paths.tocPath];
  for (const file of files) utimesSync(file, 1_600_000_000, 1_600_000_000);
  const snapshot = () =>
    files.map((file) => ({
      content: readFileSync(file, 'utf8'),
      mtime: statSync(file, { bigint: true }).mtimeNs,
    }));
  const before = snapshot();
  update('--check-only');
  assert.deepEqual(snapshot(), before);

  update();
  assert.equal(readKnowledgeFile(modulePath).frontmatter.last_synced_commit, head);
  assert.equal(readManifest(paths.manifestPath).entries[0]?.last_synced_commit, head);
  assert.match(readFileSync(paths.tocPath, 'utf8'), /modules\/math\.md/);
});
