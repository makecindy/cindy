import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the conflict report locates raw Git paths and escapes special characters only in the terminal', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-conflict-hotspots-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'global.gitconfig') });
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  const options = { cwd: root, env, encoding: 'utf8', stdio: 'pipe' };
  const git = (args, input) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { ...options, input }).trim();
  git(['init', '--bare', '--quiet']);
  git(['config', 'core.quotePath', 'true']);
  git(['remote', 'add', 'origin', '.']);
  const escaped = ['a"b.ts', 'line\nbreak.ts', 'esc\u001b.ts'];
  const files = ['plain.ts', 'two words.ts', '测试 文件.ts', ...escaped, 'c1\u009b.ts', 'bidi\u202e.ts'];
  const commit = (value, parent) => {
    const blob = git(['hash-object', '-w', '--stdin'], 'export function total() {\n  return ' + value + ';\n}\n');
    const tree = git(['mktree', '-z'], files.map((name) => '100644 blob ' + blob + '\t' + name + '\0').join(''));
    return git(['commit-tree', tree, '-m', 'fixture', ...(parent ? ['-p', parent] : [])]);
  };
  const parent = commit(0);
  const base = commit(1, parent);
  git(['update-ref', 'refs/pull/1/head', commit(2, parent)]);
  const preload = [
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const run = cp.execFileSync;',
    'cp.execFileSync = (cmd, args, opts) => {',
    "  if (cmd === 'gh') return JSON.stringify([{number: 1, mergeable: 'CONFLICTING', updatedAt: new Date().toISOString()}]);",
    "  if (cmd === 'git' && args[0] === 'remote') return 'https://github.com/example/fixture.git';",
    '  return run(cmd, args, opts);',
    '};',
    'syncBuiltinESMExports();',
  ].join('\n');
  const cli = fileURLToPath(new URL('../repo-conflict-hotspots.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, '--base', base, '--json', 'result.json',
  ], options);
  const report = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  assert.deepEqual(report.failed, []);
  assert.deepEqual(report.located.map((entry) => entry.file).sort(), [...files].sort());
  for (const entry of report.located) {
    assert.deepEqual(entry.spots, [{ spot: 'export function total() {', prs: 1 }]);
  }
  assert.ok(output.includes('测试 文件.ts'));
  assert.ok(output.includes('c1\\u009b.ts'));
  assert.ok(output.includes('bidi\\u202e.ts'));
  assert.doesNotMatch(output, /[\u009b\u202e]/);
  for (const file of escaped) {
    assert.ok(!output.includes(file));
    assert.equal(output.split(JSON.stringify(file)).length, 3);
  }
});
