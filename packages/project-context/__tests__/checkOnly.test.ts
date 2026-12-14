import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from '../src/config.js';
import { makeFrontmatter, writeKnowledgeFile } from '../src/knowledge.js';
import { rebuildManifestFromDisk, writeManifest } from '../src/manifest.js';

for (const legacy of [false, true]) {
  for (const command of ['update', 'refresh']) {
    test(`${command} --check-only leaves the ${legacy ? 'legacy' : 'current'} knowledge tree untouched`, (t) => {
      const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'pctx-check-only-')));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      const globalConfig = path.join(cwd, 'empty.gitconfig');
      writeFileSync(globalConfig, '');
      const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
      };
      const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
      git('init', '--quiet');
      git('config', '--local', 'user.name', 'Project Context Test');
      git('config', '--local', 'user.email', 'pctx@example.invalid');
      git('commit', '--quiet', '--allow-empty', '-m', 'Baseline');
      const paths = resolvePaths(cwd);
      const modulePath = path.join(paths.modulesDir, 'math.md');
      writeKnowledgeFile(modulePath, makeFrontmatter({
        id: 'math', type: 'module', covers: ['math.ts'], head: git('rev-parse', 'HEAD'),
      }), '# Math\n');
      writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
      writeFileSync(path.join(cwd, 'math.ts'), 'export const answer = 42;\n');
      git('add', '--', 'math.ts');
      git('commit', '--quiet', '-m', 'Update math');
      const legacyRoot = path.join(cwd, '.xdmaker');
      const currentRoot = path.join(cwd, '.cindy');
      if (legacy) renameSync(currentRoot, legacyRoot);
      const context = path.join(legacy ? legacyRoot : currentRoot, 'project-knowledge');
      const mtime = () => statSync(context, { bigint: true }).mtimeNs;
      const manifest = path.join(context, 'manifest.yaml');
      utimesSync(context, 1_600_000_000, 1_600_000_000);
      const before = { mtime: mtime(), manifest: readFileSync(manifest, 'utf8') };
      const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
      const run = () => execFileSync(process.execPath, [
        '--import', import.meta.resolve('tsx'), cli, command, ...(command === 'refresh' ? ['--all'] : []), '--check-only',
      ], { cwd, env, encoding: 'utf8' });
      const result = run();
      assert.match(result, /math/);
      assert.equal(existsSync(currentRoot), !legacy);
      assert.equal(existsSync(legacyRoot), legacy);
      assert.equal(existsSync(path.join(context, '.lock')), false);
      assert.deepEqual({ mtime: mtime(), manifest: readFileSync(manifest, 'utf8') }, before);

      const lockPath = path.join(context, '.lock');
      writeFileSync(lockPath, 'held by writer');
      const heldMtime = mtime();
      assert.match(run(), /lock held/);
      assert.equal(readFileSync(lockPath, 'utf8'), 'held by writer');
      assert.equal(mtime(), heldMtime);

      rmSync(lockPath);
      const configPath = path.join(context, 'config.yaml');
      writeFileSync(configPath, 'agent: custom\n');
      assert.match(run(), /math/);
      assert.equal(readFileSync(configPath, 'utf8'), 'agent: custom\n');
    });
  }
}
