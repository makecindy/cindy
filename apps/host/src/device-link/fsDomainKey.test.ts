import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { captureDirIdentity, isPhysicallyWithin, lockDomainKey, sameFsTarget, verifyDirIdentity } from './fsDomainKey.ts';

const sensitiveMount = process.env.CINDY_TEST_FS_DOMAIN_SENSITIVE_DIR;
const localApfs = process.platform === 'darwin' && fs.statfsSync(tmpdir(), { bigint: true }).type === 26n;
const apfs = { skip: !localApfs && 'requires local APFS' };
const resource = 'schedules';

function fixture(t: TestContext, parent = tmpdir()): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'fsdomain-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function inode(name: string) {
  const { dev, ino } = fs.lstatSync(name, { bigint: true });
  return { dev, ino };
}

function lock(root: string, name = resource) {
  const result = lockDomainKey(root, name);
  assert.ok(result.kind === 'key', result.kind === 'uncertain' ? result.reason : undefined);
  return result;
}

function alternateRoot(root: string) {
  return path.join(path.dirname(root), path.basename(root).replace(/^f/, 'F'));
}

function volumeMatrix(t: TestContext, root: string, caseSensitive: boolean): void {
  t.diagnostic(`APFS caseSensitive=${caseSensitive}, mounted=${Boolean(sensitiveMount && inode(root).dev === inode(sensitiveMount).dev)}`);
  const key = lock(root);
  const pairs = [['Target', 'target'], ['Σ', 'σ'], ['ς', 'σ'], ['café', 'cafe\u0301'],
    ['\u1FB3\u0323', '\u03B1\u0323\u03B9']];
  for (const [index, [left, right]] of pairs.entries()) {
    const dir = path.join(root, `Case${index}`);
    fs.mkdirSync(dir);
    const a = path.join(dir, left);
    const b = path.join(dir, right);
    const before = index === 0 ? (caseSensitive ? 'different' : 'same') : 'uncertain';
    assert.equal(sameFsTarget(a, b).kind, before, `missing ${left} / ${right}`);
    fs.writeFileSync(a, 'first', { flag: 'wx' });
    const alias = fs.existsSync(b);
    if (index === 0) assert.equal(alias, !caseSensitive);
    if (!caseSensitive && index > 0) assert.equal(alias, true, `APFS lookup ${left} / ${right}`);
    t.diagnostic(`${left} / ${right}: native alias=${alias}`);
    if (alias) {
      assert.deepEqual(inode(b), inode(a));
      assert.equal(fs.readFileSync(b, 'utf8'), 'first');
      assert.equal(sameFsTarget(a, b).kind, 'same');
    } else {
      assert.throws(() => inode(b), { code: 'ENOENT' });
      fs.writeFileSync(b, 'second', { flag: 'wx' });
      assert.notDeepEqual(inode(b), inode(a));
      assert.equal(sameFsTarget(a, b).kind, 'different');
    }
    assert.equal(lock(root).key, key.key);
  }
}

test('APFS volume matrix measures ASCII and Unicode aliases by actually creating files', apfs, t => {
  const root = fixture(t);
  volumeMatrix(t, root, !fs.existsSync(alternateRoot(root)));
});

test('case-sensitive APFS distinguishes differently spelled roots and file slots', apfs, t => {
  const root = fixture(t, sensitiveMount);
  if (!sensitiveMount && fs.existsSync(alternateRoot(root))) {
    t.diagnostic('case-sensitive lookup substitute');
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (name: string) => lstat(
      name === alternateRoot(root) ? path.join(root, 'absent-witness') : name, { bigint: true },
    ));
    assert.equal(sameFsTarget(path.join(root, 'Target'), path.join(root, 'target')).kind, 'different');
    return;
  }
  assert.equal(fs.existsSync(alternateRoot(root)), false);
  volumeMatrix(t, root, true);
  const a = path.join(root, 'Project');
  const b = path.join(root, 'project');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  assert.notEqual(lock(a).key, lock(b).key);
  if (sensitiveMount) {
    const other = fixture(t);
    assert.equal(sameFsTarget(path.join(sensitiveMount, 'New'), path.join(sensitiveMount, 'new')).kind, 'different');
    assert.deepEqual(isPhysicallyWithin(root, other), { kind: 'uncertain', reason: 'mount_boundary' });
    assert.equal(sameFsTarget(`${sensitiveMount}/../.`, other).kind, 'uncertain');
  }
});

test('5A-3b shares one project lock across aliases and rejects a replaced root', apfs, t => {
  const root = fixture(t);
  const project = path.join(root, 'Project');
  const nested = path.join(project, 'Nested');
  const link = path.join(root, 'Link');
  fs.mkdirSync(nested, { recursive: true });
  fs.symlinkSync(nested, link, 'dir');
  const held = lock(project);
  assert.deepEqual(held.anchor.identity, { ...inode(project),
    birthtimeNs: fs.lstatSync(project, { bigint: true }).birthtimeNs });
  assert.equal(lock(`${link}/./..`).key, held.key);
  assert.equal(sameFsTarget(`${link}/../missing`, path.join(project, 'missing')).kind, 'same');
  assert.notEqual(lock(project, 'other-resource').key, held.key);
  fs.renameSync(project, path.join(root, 'Previous'));
  fs.mkdirSync(project);
  assert.equal(verifyDirIdentity(held.anchor).kind, 'changed');
  assert.notEqual(lock(project).key, held.key);
  assert.equal(lockDomainKey(path.join(project, 'missing'), resource).kind, 'uncertain');
});

test('a stable root lock survives intermediate directory creation and hard-link aliases', apfs, t => {
  const root = fixture(t);
  const dir = path.join(root, 'Intermediate');
  const target = path.join(dir, 'Item');
  const alias = path.join(root, 'Alias');
  const held = lock(root);
  assert.equal(sameFsTarget(target, target).kind, 'same');
  fs.mkdirSync(dir);
  assert.equal(lock(root).key, held.key);
  fs.writeFileSync(target, 'payload');
  fs.linkSync(target, alias);
  assert.equal(sameFsTarget(target, alias).kind, 'same');
  assert.equal(lock(root).key, held.key);
  assert.equal(verifyDirIdentity(held.anchor).kind, 'current');
});

test('case evidence rechecks both spellings and rebuilds after a contradictory lookup', apfs, async t => {
  const root = fixture(t);
  if (!fs.existsSync(alternateRoot(root))) return t.skip('requires a case-insensitive APFS volume');
  const a = path.join(root, 'Target');
  const b = path.join(root, 'target');
  const lstat = fs.lstatSync;
  let hideAlternate = true;
  t.mock.method(fs, 'lstatSync', (name: string) => lstat(
    hideAlternate && name === alternateRoot(root) ? path.join(root, 'absent-witness') : name, { bigint: true },
  ));
  assert.equal(sameFsTarget(a, b).kind, 'different');
  hideAlternate = false;
  assert.deepEqual(sameFsTarget(a, b), { kind: 'uncertain', reason: 'case_probe_changed' });
  const cold: typeof import('./fsDomainKey.ts') = await import(new URL('./fsDomainKey.ts?cold', import.meta.url).href);
  assert.deepEqual(sameFsTarget(a, b), cold.sameFsTarget(a, b));
  assert.equal(sameFsTarget(a, b).kind, 'same');
  fs.writeFileSync(a, 'payload', { flag: 'wx' });
  assert.deepEqual(inode(a), inode(b));
});

test('nonzero synthetic and zero inode identities fail closed', t => {
  const root = fixture(t);
  const a = path.join(root, 'A');
  const b = path.join(root, 'B');
  fs.writeFileSync(a, 'left');
  fs.writeFileSync(b, 'right');
  assert.notDeepEqual(inode(a), inode(b));
  const lstat = fs.lstatSync;
  const statfs = fs.statfsSync;
  let forgedIno = 42n;
  let type = 0n;
  t.mock.method(fs, 'lstatSync', (name: string) => {
    const identity = lstat(name, { bigint: true });
    return name === a || name === b ? Object.assign(identity, { ino: forgedIno }) : identity;
  });
  t.mock.method(fs, 'statfsSync', (name: string) => Object.assign(statfs(name, { bigint: true }), { type }));
  assert.equal(sameFsTarget(a, b).kind, 'uncertain');
  assert.equal(lockDomainKey(root, resource).kind, 'uncertain');
  assert.equal(sameFsTarget(path.join(root, 'missing'), path.join(root, 'Missing')).kind, 'uncertain');
  type = 26n;
  forgedIno = 0n;
  assert.deepEqual(sameFsTarget(a, b), { kind: 'uncertain', reason: 'identity_unavailable' });
  const slowFs = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
  if (process.env.CINDY_TEST_SLOW_FS === '1') assert.ok(slowFs?.first.some((delay: number) => delay > 0));
  t.diagnostic(`slow-fs ${JSON.stringify(slowFs ?? null)}`);
});

test('replacing the nearest ancestor during case probing invalidates the comparison', apfs, t => {
  const container = fixture(t);
  const root = path.join(container, 'fixed');
  const alternate = path.join(container, 'Fixed');
  const existing = path.join(container, 'Existing');
  fs.writeFileSync(existing, 'fixture');
  fs.mkdirSync(root);
  const lstat = fs.lstatSync;
  let swapped = false;
  t.mock.method(fs, 'lstatSync', (name: string) => {
    if (!swapped && name === alternate) {
      swapped = true;
      fs.renameSync(root, path.join(container, 'Previous'));
      fs.mkdirSync(root);
    }
    return lstat(name, { bigint: true });
  });
  assert.equal(sameFsTarget(path.join(root, 'Target'), existing).kind, 'uncertain');
  assert.equal(swapped, true);
});

test('5G-1a verifies owner and partner directories even when the partner inode survives', apfs, t => {
  const root = fixture(t);
  const owner = path.join(root, 'Owner');
  const home = path.join(owner, 'Bot');
  const alias = path.join(root, 'Alias');
  fs.mkdirSync(home, { recursive: true });
  fs.symlinkSync(owner, alias, 'dir');
  assert.equal(captureDirIdentity(alias).kind, 'uncertain');
  assert.equal(captureDirIdentity(`${alias}/.`).kind, 'uncertain');
  const ownerSnapshot = captureDirIdentity(alias, { followSymlink: true });
  const homeSnapshot = captureDirIdentity(home);
  assert.ok(ownerSnapshot.kind === 'directory' && homeSnapshot.kind === 'directory');
  const previous = path.join(root, 'Previous');
  fs.renameSync(owner, previous);
  fs.mkdirSync(owner);
  fs.renameSync(path.join(previous, 'Bot'), home);
  assert.equal(verifyDirIdentity(homeSnapshot).kind, 'current');
  assert.equal(verifyDirIdentity(ownerSnapshot).kind, 'changed');
});

test('6H-2b-1 classifies physical ancestry through APFS Data aliases and rejects links and changes', apfs, t => {
  const root = fixture(t);
  const ssh = path.join(root, 'Ssh');
  const state = path.join(ssh, 'State');
  const link = path.join(root, 'Link');
  fs.mkdirSync(state, { recursive: true });
  fs.symlinkSync(state, link, 'dir');
  const alias = path.join('/System/Volumes/Data', ssh);
  if (fs.existsSync(alias)) {
    t.diagnostic(`APFS Data alias lexicalPathsDiffer=${fs.realpathSync.native(ssh) !== fs.realpathSync.native(alias)}`);
    assert.deepEqual(inode(alias), inode(ssh));
    assert.equal(isPhysicallyWithin(state, alias).kind, 'within');
    assert.equal(isPhysicallyWithin(path.join(alias, 'State'), ssh).kind, 'within');
  }
  assert.equal(isPhysicallyWithin(state, root).kind, 'within');
  assert.equal(isPhysicallyWithin(ssh, state).kind, 'outside');
  const file = path.join(state, 'config');
  fs.writeFileSync(file, 'fixture');
  assert.equal(isPhysicallyWithin(file, ssh).kind, 'within');
  assert.equal(isPhysicallyWithin(`${state}/../State/.`, ssh).kind, 'within');
  assert.equal(isPhysicallyWithin(`${link}/../State`, ssh).kind, 'uncertain');
  const lstat = fs.lstatSync;
  let swapped = false;
  t.mock.method(fs, 'lstatSync', (name: string) => {
    if (!swapped && name === `${state}/..`) {
      swapped = true;
      fs.renameSync(state, path.join(root, 'Previous'));
      fs.mkdirSync(state);
    }
    return lstat(name, { bigint: true });
  });
  assert.equal(isPhysicallyWithin(state, ssh).kind, 'uncertain');
  assert.equal(swapped, true);
});
