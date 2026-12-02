import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { planUpdates } from './apply-sync.mjs';
import { restoreSnapshot, updateSnapshot } from './snapshot.mjs';
import { checkPages } from './check-docs.mjs';
import { mirrorBody, renderErrors } from './generate-reference.mjs';
import { fetchReleases } from './lib/releases.mjs';
import { fingerprint } from './build-fingerprint.mjs';
import { DOCS_APP_DIR, loadPages } from './lib/pages.mjs';

const revision = 'a'.repeat(40);
const today = '2026-12-02';
const guide = {
  slug: 'devices/mobile', sources: ['apps/mobile/src/auth/**'],
  en: { title: 'Connect', description: 'Find the computer.', body: 'Scan the QR code.' },
  'zh-cn': { title: '连接电脑', description: '找到电脑。', body: '扫描二维码。' },
};
const result = pages => ({ pages, unresolved: [] });
function fixture(t) {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-guide-'));
  t.after(() => fs.rmSync(contentDir, { recursive: true, force: true }));
  return { contentDir, revision, today };
}

test('sync produces paired guides, skips identical copy, and stops on incomplete evidence', t => {
  const opts = fixture(t);
  assert.equal(planUpdates(result([]), opts).size, 0);
  const first = updateSnapshot([], result([guide]), opts);
  assert.equal(first.changed, 2);
  assert.equal(loadPages(opts.contentDir).length, 2);
  const repeat = updateSnapshot(first.entries, result([guide]), opts);
  assert.deepEqual(repeat, { entries: first.entries, changed: 0 });
  assert.throws(() => planUpdates({ ...result([guide]), unresolved: ['Needs evidence'] }, opts));
  assert.throws(() => planUpdates(result([{ ...guide, en: null }]), opts));
  assert.throws(() => planUpdates(result([guide, guide]), opts));
});

test('restore validates data and respects subsequent manual edits', t => {
  const opts = fixture(t);
  const fresh = fixture(t);
  const { entries } = updateSnapshot([], result([guide]), opts);
  assert.deepEqual(restoreSnapshot(entries, fresh.contentDir), entries);
  const file = path.join(fresh.contentDir, 'en/devices/mobile.md');
  const body = fs.readFileSync(file, 'utf8');
  assert.ok(body.includes(revision) && body.includes(guide.en.body));
  fs.writeFileSync(file, 'Manual guide');
  assert.deepEqual(restoreSnapshot(entries, fresh.contentDir), []);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Manual guide');
  assert.throws(() => restoreSnapshot([{ ...entries[0], page: { ...guide, slug: '../outside' } }], fresh.contentDir));
});

test('automatic copy accepts site links and rejects unsafe or generated content', t => {
  const opts = fixture(t);
  for (const body of ['[Next](/docs/en/start/install/)', '[Next][a]\n\n[a]: /docs/en/start/install/', ':::cn\n文本\n:::']) {
    assert.equal(planUpdates(result([{ ...guide, en: { ...guide.en, body } }]), opts).size, 2);
  }
  for (const body of ['<img src="image">', '[x](../elsewhere)', '[ref][q]\n\n[q]: https://example.org/',
    'https://example.org/', '![image](/docs/en/)', ':note[hello]{#id}']) {
    assert.throws(() => planUpdates(result([{ ...guide, en: { ...guide.en, body } }]), opts), undefined, body);
  }
  for (const slug of ['../out', 'reference/faq', 'work/offline-buddy', 'start/sample.mdx']) {
    assert.throws(() => planUpdates(result([{ ...guide, slug }]), opts));
  }
  assert.throws(() => planUpdates(result([{ ...guide, sources: ['docs/../private'] }]), opts));
});

test('published reference text and fingerprints follow their actual inputs', () => {
  const baseline = { market: 'global', docsTree: 'a', sources: 'x', releases: [], guides: [], publisher: 'z' };
  for (const [key, value] of Object.entries({ market: 'cn', docsTree: 'b', sources: 'y', releases: [1], guides: [guide], publisher: 'v2' })) {
    assert.notEqual(fingerprint(baseline), fingerprint({ ...baseline, [key]: value }));
  }
  assert.equal(fingerprint(baseline), fingerprint({ ...baseline }));
  assert.match(mirrorBody('docs/faq.md', '# FAQ\n\n[简体中文](faq.zh-CN.md)\n\n[Privacy](privacy-and-telemetry.md)'), /\[Privacy\]\(\/docs\/en\/reference\/privacy\/\)/);
  assert.notEqual(renderErrors({ ipcError: { SSH_AGENT_UNAVAILABLE: 'First' } }), renderErrors({ ipcError: { SSH_AGENT_UNAVAILABLE: 'Second' } }));
  const invalid = { title: 'T', description: 'D', sources: ['docs/a'], verified: '2026-02-30' };
  assert.ok(checkPages([{ locale: 'en', rel: 'start/a.md', data: invalid }], { files: ['docs/a'], today: new Date(today) }).errors.some(msg => msg.includes('YYYY-MM-DD')));
});

test('a failed or competing publication never advances the Git cursor', t => {
  const { contentDir: root } = fixture(t);
  const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'checkout');
  run('git', ['init', '-q', '--bare', remote], root);
  run('git', ['init', '-q', '-b', 'main', repo], root);
  const git = (...args) => run('git', args, repo);
  git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('remote', 'add', 'origin', remote);
  git('commit', '--allow-empty', '-qm', 'Product version');
  const head = git('rev-parse', 'HEAD');
  fs.mkdirSync(path.join(repo, 'apps/docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'apps/docs/sync-state.json'), JSON.stringify({ lastSyncedCommit: head }));
  const store = (...args) => run('bash', [path.join(DOCS_APP_DIR, 'scripts/snapshot-store.sh'), ...args], repo);
  assert.equal(store('read'), 'parent=');
  const dir = path.join(repo, 'apps/docs/.sync');
  assert.throws(() => store('publish', ''));
  assert.equal(git('ls-remote', '--heads', 'origin'), '');
  fs.writeFileSync(path.join(dir, 'through'), today + 'T10:30:00Z\n');
  fs.writeFileSync(path.join(dir, 'active.json'), '[]\n');
  store('publish', '');
  const parent = store('read').slice('parent='.length);
  assert.equal(parent.length, 40);
  assert.throws(() => store('publish', ''));
  assert.equal(store('read'), 'parent=' + parent);
  assert.equal(fs.readFileSync(path.join(dir, 'reviewed'), 'utf8').trim(), head);
  assert.equal(git('ls-tree', '--name-only', parent), 'guides.json\nreviewed\nthrough');
});

test('release lookup crosses pages full of prereleases and returns stable records', async () => {
  const beta = { tag_name: 'v2-beta', draft: false, prerelease: true };
  const stable = { tag_name: 'v1', body: 'Release' };
  const batches = [Array(100).fill(beta), [stable]];
  let seen = 0;
  const releases = await fetchReleases(async url => {
    assert.ok(url.endsWith('page=' + (++seen)));
    return { ok: true, json: async () => batches.shift() };
  });
  assert.deepEqual(releases.map(entry => entry.tag_name), ['v1']);
});
