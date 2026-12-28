import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInit } from '../src/commands/init.js';
import { loadConfig, resolvePaths } from '../src/config.js';
import { discoverModules } from '../src/discovery.js';

test('pnpm discovery applies exact and wildcard exclusions without overriding explicit roots', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'pctx-discovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['apps/docs', 'apps/main', 'apps/demo-one', 'packages/docs']) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'index.ts'), 'export {};');
  }
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), [
    'packages:',
    '  - apps/*',
    "  - '!apps/docs'",
    "  - '!apps/demo-*'",
    '  - packages/*',
  ].join('\n'));
  const config = loadConfig(path.join(root, 'config.yaml'));
  assert.deepEqual(discoverModules(root, config).map((m) => m.path), ['apps/main', 'packages/docs']);
  assert.deepEqual(discoverModules(root, { ...config, module_ignore: ['apps/main'] }).map((m) => m.path), ['packages/docs']);
  assert.deepEqual(discoverModules(root, { ...config, module_roots: ['apps/docs'] }).map((m) => m.path), ['apps/docs']);
});

function workspace(t: TestContext, dirs: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'pctx-glob-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of dirs) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'index.ts'), 'export {};');
  }
  const config = loadConfig(path.join(root, 'config.yaml'));
  const paths = (...roots: string[]) =>
    discoverModules(root, { ...config, module_roots: roots }).map((m) => m.path);
  return { root, paths };
}

test('package workspaces expand intermediate stars and preserve single-level results', (t) => {
  const { root, paths } = workspace(t, ['packages/web/ui', 'packages/api/shared', 'packages/api/server', 'apps/main']);
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*/*'] }));
  assert.deepEqual(paths(), ['packages/api/server', 'packages/api/shared', 'packages/web/ui']);
  assert.deepEqual(paths('packages/*'), ['packages/api', 'packages/web']);
  assert.deepEqual(paths('missing/*/*', 'apps/*', 'packages/*/shared', 'packages\\*\\s*'), [
    'apps/main', 'packages/api/shared', 'packages/api/server',
  ]);
  assert.deepEqual(paths('packages/**/shared'), []);
  assert.deepEqual(paths('./apps/main'), ['./apps/main']);
});

test('nested expansion respects exclusions and source scan depth', (t) => {
  const { root, paths } = workspace(t, [
    'packages/api/core/a/b/c/d', 'packages/api/deep/a/b/c/d/e', 'packages/web/demo',
  ]);
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - packages/*/*\n  - '!packages/*/demo'\n");
  assert.deepEqual(paths(), ['packages/api/core']);
});

test('only intermediate stars skip links, node_modules and parent paths', (t) => {
  const { root, paths } = workspace(t, ['packages/api/core', 'packages/node_modules/bad', 'packages/api/node_modules']);
  const outside = workspace(t, ['outside']);
  symlinkSync(outside.root, path.join(root, 'packages/link'), 'junction');
  assert.deepEqual(paths('packages/*/*', 'packages/*/node_modules', 'packages/node_modules/*/*'), [
    'packages/api/core',
  ]);
  assert.deepEqual(paths('packages/link/*', 'packages/link/outside', 'packages/node_modules/*'), [
    'packages/link/outside', 'packages/node_modules/bad',
  ]);
  assert.deepEqual(paths('packages/*'), ['packages/api', 'packages/node_modules']);
  const sibling = '../' + path.basename(outside.root);
  assert.deepEqual(paths(sibling + '/*'), [sibling + '/outside']);
  assert.deepEqual(paths('../*/outside'), []);
});

for (const [pattern, link, modulePath, inside] of [
  ['linked', 'linked', 'linked', false],
  ['alias/*', 'alias', 'alias/lib', false],
  ['alias/lib', 'alias', 'alias/lib', true],
] as const) {
  test('init --prune keeps existing knowledge for ' + pattern, async (t) => {
    const { root, paths } = workspace(t, ['good', modulePath]);
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root,
      GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
    git('init', '--quiet');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--quiet', '--allow-empty', '-m', 'Base');
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['good', pattern] }));
    const id = modulePath.replaceAll('/', '--');
    const file = path.join(resolvePaths(root).modulesDir, id + '.md');
    await runInit({ cwd: root });
    fs.appendFileSync(file, '\nHandwritten notes\n');

    const target = path.join(inside ? root : workspace(t, []).root, 'real');
    const source = path.join(root, link);
    fs.renameSync(source, target);
    symlinkSync(target, source, 'junction');
    const result = await runInit({ cwd: root, prune: true });
    assert.deepEqual(result.orphans, []);
    assert.deepEqual(result.pruned, []);
    assert.deepEqual(paths(), ['good', modulePath]);
    assert.match(fs.readFileSync(file, 'utf8'), /Handwritten notes/);
  });
}

test('nested expansion stops before handing a partial module list to init', (t) => {
  const { root, paths } = workspace(t, ['packages/api/core']);
  const original = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (file: string, options: { withFileTypes: true }) =>
    file === path.join(root, 'packages')
      ? Array.from({ length: 4097 }, (_, i) => ({ name: 'team' + i, isDirectory: () => true }))
      : original(file, options),
  );
  assert.throws(() => paths('packages/*/*'), /4096/);
});
