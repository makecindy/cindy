import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fsDomainKey, sameFsTarget } from './fsDomainKey.ts';

const sensitiveMount = process.env.CINDY_TEST_FS_DOMAIN_SENSITIVE_DIR;

async function fixture(t: TestContext, parent = tmpdir()) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(parent, 'fsdomain-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Witness'));
  return root;
}

async function key(name: string) {
  const result = await fsDomainKey(name);
  assert.ok(result.kind === 'key', result.kind === 'uncertain' ? result.reason : undefined);
  return result;
}

async function insensitive(root: string): Promise<boolean> {
  return fs.lstat(path.join(root, 'witness')).then(() => true, error => {
    assert.equal(error.code, 'ENOENT');
    return false;
  });
}

async function matrix(root: string, caseSensitive: boolean) {
  const file = (name: string) => path.join(root, name);
  const first = await key(file('Missing'));
  const { dev, ino } = await fs.lstat(root, { bigint: true });
  assert.deepEqual(first.ancestor, { dev, ino });
  assert.equal(first.caseSensitive, caseSensitive);
  assert.equal((await sameFsTarget(file('Missing'), file('missing'))).kind, caseSensitive ? 'different' : 'same');
  const apfs = process.platform === 'darwin' && (await fs.statfs(root, { bigint: true })).type === 26n;
  if (!apfs && !caseSensitive) return;
  assert.equal((await sameFsTarget(file('café'), file('cafe\u0301'))).kind, 'same');
  for (const [a, b] of [['Σ', 'σ'], ['ς', 'σ'], ['Straße', 'STRASSE']]) {
    assert.equal((await sameFsTarget(file(a), file(b))).kind, caseSensitive ? 'different' : 'same');
  }
  assert.equal((await sameFsTarget(file('I'), file('ı'))).kind, 'different');
}

test('derives keys from the default volume’s measured case mode', async t => {
  const root = await fixture(t);
  const caseSensitive = !await insensitive(root);
  t.diagnostic(`default volume caseSensitive=${caseSensitive}`);
  await matrix(root, caseSensitive);
});

test('keeps distinct case keys on a case-sensitive volume', async t => {
  const root = await fixture(t, sensitiveMount);
  if (!sensitiveMount && await insensitive(root)) {
    const lstat = fs.lstat;
    const alternate = path.join(path.dirname(root), path.basename(root).replace(/^f/, 'F'));
    t.mock.method(fs, 'lstat', (name: string) => lstat(
      name === alternate || name === path.join(root, 'witness') ? path.join(root, 'absent') : name,
      { bigint: true },
    ));
    t.diagnostic('case-sensitive probe substitute');
  }
  await matrix(root, true);
  if (sensitiveMount) assert.equal((await fsDomainKey(sensitiveMount)).kind, 'uncertain');
});

test('resolves symlink aliases and dot components with filesystem semantics', async t => {
  const root = await fixture(t);
  const dir = path.join(root, 'Witness');
  const link = path.join(root, 'Link');
  await fs.symlink(dir, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await sameFsTarget(dir, link)).kind, 'same');
  const { sep } = path;
  assert.equal((await key(`${link}${sep}.${sep}entry`)).key, (await key(path.join(dir, 'entry'))).key);
  assert.equal((await key(`${link}${sep}..${sep}entry`)).key, (await key(path.join(root, 'entry'))).key);
});

test('replacing the owner root changes the key and a replacement during probing fails closed', async t => {
  const root = await fixture(t);
  const target = path.join(root, 'missing');
  const first = await key(target);
  await fs.rename(root, `${root}-old`);
  t.after(() => fs.rm(`${root}-old`, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'Witness'), { recursive: true });
  const lstat = fs.lstat;
  let replaced = false;
  const alternate = path.join(path.dirname(root), path.basename(root).replace(/^f/, 'F'));
  t.mock.method(fs, 'lstat', async (name: string) => {
    if (!replaced && (name === alternate || name === path.join(root, 'witness'))) {
      replaced = true;
      await fs.rm(root, { recursive: true });
      await fs.mkdir(path.join(root, 'Witness'), { recursive: true });
    }
    return lstat(name, { bigint: true });
  });
  assert.equal((await fsDomainKey(target)).kind, 'uncertain');
  assert.equal(replaced, true);
  assert.notEqual((await key(target)).key, first.key);
  const slowFs = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
  if (process.env.CINDY_TEST_SLOW_FS === '1') assert.ok(slowFs?.first.length);
  t.diagnostic(`slow-fs ${JSON.stringify(slowFs ?? null)}`);
});
