import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findAffectedPages, isUserFacingPath, sourceToRegExp } from './lib/pages.mjs';
import { checkPages } from './check-docs.mjs';
import { extractNotes, renderReleases } from './fetch-releases.mjs';
import { parseArgs } from './affected-pages.mjs';

test('sources without wildcards match the path and everything below it', () => {
  const re = sourceToRegExp('apps/mobile/src/remote');
  assert.ok(re.test('apps/mobile/src/remote'));
  assert.ok(re.test('apps/mobile/src/remote/pair.ts'));
  assert.ok(!re.test('apps/mobile/src/remoteX.ts'));
});

test('glob sources support *, ** and ?', () => {
  assert.ok(sourceToRegExp('apps/desktop/src/renderer/**/Remote*.tsx').test('apps/desktop/src/renderer/a/b/RemotePanel.tsx'));
  assert.ok(sourceToRegExp('apps/desktop/src/renderer/**/Remote*.tsx').test('apps/desktop/src/renderer/RemotePanel.tsx'));
  assert.ok(!sourceToRegExp('docs/*.md').test('docs/sub/a.md'));
  assert.ok(sourceToRegExp('docs/faq.?h-CN.md').test('docs/faq.zh-CN.md'));
});

test('affected pages group changed files and skip tests', () => {
  const pages = [
    { rel: 'devices/mobile.md', data: { sources: ['apps/mobile/src/pairing/**'] } },
    { rel: 'models/overview.md', data: { sources: ['packages/model-providers'] } },
  ];
  const result = findAffectedPages(pages, [
    'apps/mobile/src/pairing/scan.ts',
    'apps/mobile/src/pairing/__tests__/scan.test.ts',
    'packages/model-providers/src/list.ts',
    'apps/desktop/src/renderer/components/NewThing.tsx',
    'scripts/ci-changes.mjs',
    'apps/docs/src/content/docs/en/index.mdx',
  ]);
  assert.deepEqual(result.pages, [
    { page: 'devices/mobile.md', files: ['apps/mobile/src/pairing/scan.ts'] },
    { page: 'models/overview.md', files: ['packages/model-providers/src/list.ts'] },
  ]);
  assert.deepEqual(result.unmatchedUserFacing, ['apps/desktop/src/renderer/components/NewThing.tsx']);
});

test('user-facing classification ignores tests, fixtures and the docs app', () => {
  assert.ok(isUserFacingPath('apps/desktop/src/renderer/App.tsx'));
  assert.ok(!isUserFacingPath('apps/desktop/src/renderer/__tests__/App.test.tsx'));
  assert.ok(!isUserFacingPath('apps/docs/astro.config.mjs'));
  assert.ok(!isUserFacingPath('.github/workflows/ci.yml'));
});

test('checkPages reports missing pairs, bad sources and stale pages', () => {
  const page = (locale, rel, data) => ({ locale, rel, data });
  const good = { title: 'T', description: 'D', sources: ['apps/x'], verified: '2026-12-01' };
  const { errors, warnings } = checkPages([
    page('zh-cn', 'a.md', good),
    page('en', 'a.md', good),
    page('zh-cn', 'b.md', { ...good, sources: ['nope/**'] }),
    page('en', 'old.md', { ...good, verified: '2026-01-01' }),
    page('zh-cn', 'old.md', { ...good, verified: '2026-01-01', markets: ['mars'] }),
  ], { files: ['apps/x/y.ts'], today: new Date('2026-12-02T00:00:00Z') });
  assert.ok(errors.some((e) => e.includes('zh-cn/b.md: source "nope/**" matches no file')));
  assert.ok(errors.some((e) => e.includes('en/b.md: missing translation')));
  assert.ok(errors.some((e) => e.includes('"markets"')));
  assert.equal(warnings.length, 2);
});

test('release notes keep the user-facing section only', () => {
  const body = 'Desktop release 0.1.153\r\n\r\n## 更新说明\r\n### 🧭 模型\r\n内容 @a\r\n\r\n## PRs\r\n[#1](x)\r\n\r\n---\r\n- commit: `abc`';
  assert.equal(extractNotes(body), '### 🧭 模型\n内容 @a');
  const rendered = renderReleases([
    { tag_name: 'v2-beta', prerelease: true, body },
    { tag_name: 'v1', prerelease: false, published_at: '2026-12-01T00:00:00Z', body },
  ]);
  assert.ok(rendered.startsWith('## v1 · 2026-12-01'));
  assert.ok(!rendered.includes('v2-beta'));
});

test('affected-pages argument parsing', () => {
  assert.deepEqual(parseArgs(['--since', 'abc', '--json']), { since: 'abc', until: 'HEAD', json: true });
  assert.deepEqual(parseArgs(['--files', 'a', 'b']).files, ['a', 'b']);
  assert.throws(() => parseArgs([]));
});

test('docs CLI entry points report errors from a checkout with spaces', (t) => {
  const root = fs.mkdtempSync(path.join(import.meta.dirname, 'docs cli '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'apps', 'docs', 'scripts');
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, 'lib', 'pages.mjs'), path.join(scripts, 'lib', 'pages.mjs'));

  for (const [name, message] of [
    ['check-docs.mjs', 'No docs pages found.'],
    ['affected-pages.mjs', 'Pass --since <commit> or --files <path...>.'],
    ['sync-context.mjs', 'Pass --out <dir>.'],
  ]) {
    const entry = path.join(scripts, name);
    fs.copyFileSync(path.join(import.meta.dirname, name), entry);
    const result = spawnSync(process.execPath, [entry], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1, name);
    assert.equal(result.stderr.trim(), message, name);
  }
});
