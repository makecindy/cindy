import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { captureDirIdentity, lockDomainKey, verifyDirIdentity } from './fsDomainKey.ts';

const resource = 'project-automations';
const mountedHfs = process.env.CINDY_TEST_FS_DOMAIN_HFS_DIR;

function fixture(t: TestContext, parent = os.tmpdir()): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'fs-domain-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshotVolume(root: string): boolean {
  const type = fs.statfsSync(root, { bigint: true }).type;
  if (process.platform === 'darwin') {
    return type === 25n || type === 26n ||
      ((type === 27n || type === 28n) && fs.statfsSync('/', { bigint: true }).type === type);
  }
  return process.platform === 'linux' && [0xef53n, 0x58465342n, 0x9123683en, 0x01021994n].includes(type);
}

test('OS account location comes from the injected account provider', t => {
  const homedir = fixture(t);
  t.mock.method(os, 'userInfo', () => ({ homedir }));
  const expected = path.join(homedir, '.cindy', '.locks', resource + '.lock');
  assert.deepEqual(lockDomainKey(resource), { kind: 'key', key: resource, lockPath: expected });
  assert.deepEqual(lockDomainKey(resource, () => ({ homedir })),
    { kind: 'key', key: resource, lockPath: expected });
  assert.equal(fs.existsSync(path.dirname(expected)), false);
});

test('OS user locks share the existing Cindy directory without reusing its file names', t => {
  const homedir = fixture(t);
  const shared = path.join(homedir, '.cindy');
  const existing = path.join(shared, 'ghost-skill-projection-boundary.json.lock');
  const names = ['project-automations', 'ssh-directory-writer', 'companion-skills-migration'];
  const paths = names.map(name => {
    const domain = lockDomainKey(name, () => ({ homedir }));
    assert.ok(domain.kind === 'key');
    assert.equal(path.dirname(path.dirname(domain.lockPath)), shared);
    return domain.lockPath;
  });
  assert.equal(new Set([...paths, existing]).size, names.length + 1);
});

test('unavailable OS account roots refuse a lock', () => {
  const failed = () => { throw new Error('account unavailable'); };
  for (const account of [failed, () => ({ homedir: '' }), () => ({ homedir: 'relative' })]) {
    assert.deepEqual(lockDomainKey(resource, account), { kind: 'unavailable' });
  }
  assert.throws(() => lockDomainKey('../bad', failed), TypeError);
});

test('Darwin directory identity verifies matching boot evidence for alternative APFS types',
  { skip: process.platform !== 'darwin' }, t => {
    const root = fixture(t);
    const statfs = fs.statfsSync;
    let directoryType = 26n;
    let systemType = 26n;
    let systemReads = 0;
    t.mock.method(fs, 'statfsSync', (input: string) => {
      if (input === '/') systemReads++;
      return Object.assign(statfs(input, { bigint: true }), { type: input === '/' ? systemType : directoryType });
    });
    const snapshot = captureDirIdentity(root);
    assert.ok(snapshot.kind === 'directory');
    assert.equal(verifyDirIdentity(snapshot).kind, 'current');
    assert.equal(systemReads, 0);

    directoryType = 28n;
    assert.equal(captureDirIdentity(root).kind, 'uncertain');
    assert.equal(verifyDirIdentity(snapshot).kind, 'uncertain');
    systemType = 28n;
    const systemVolumeSnapshot = captureDirIdentity(root);
    assert.ok(systemVolumeSnapshot.kind === 'directory');
    assert.equal(verifyDirIdentity(systemVolumeSnapshot).kind, 'current');
    systemType = 26n;
    assert.equal(verifyDirIdentity(systemVolumeSnapshot).kind, 'uncertain');

    directoryType = 27n;
    let mountAvailable = false;
    const mount = t.mock.method(childProcess, 'execFileSync', () => {
      if (!mountAvailable) throw new Error('mount information unavailable');
      return '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n';
    });
    assert.equal(captureDirIdentity(root).kind, 'uncertain');
    assert.equal(mount.mock.callCount(), 0);
    systemType = 27n;
    assert.equal(captureDirIdentity(root).kind, 'uncertain');
    mountAvailable = true;
    const verifiedBootSnapshot = captureDirIdentity(root);
    assert.ok(verifiedBootSnapshot.kind === 'directory');
    assert.equal(verifyDirIdentity(verifiedBootSnapshot).kind, 'current');
    assert.equal(mount.mock.callCount(), 2);
  });

test('trusted snapshots detect directory replacement and refuse untrusted filesystems', t => {
  const root = fixture(t, mountedHfs);
  if (mountedHfs) assert.equal(fs.statfsSync(root, { bigint: true }).type, 25n);
  const name = path.join(root, 'Project');
  fs.mkdirSync(name);
  const original = captureDirIdentity(name);
  if (!snapshotVolume(root)) {
    assert.equal(original.kind, 'uncertain');
    return;
  }
  assert.equal(original.kind, 'directory');
  if (original.kind !== 'directory') assert.fail('missing snapshot');
  assert.equal(verifyDirIdentity(original).kind, 'current');
  const alias = path.join(root, 'Link');
  fs.symlinkSync(name, alias, 'dir');
  assert.equal(captureDirIdentity(alias + path.sep + '.').kind, 'uncertain');
  assert.equal(captureDirIdentity(alias, { followSymlink: true }).kind, 'directory');
  fs.renameSync(name, path.join(root, 'Previous'));
  fs.mkdirSync(name);
  assert.equal(verifyDirIdentity(original).kind, 'changed');
  const realStatfs = fs.statfsSync;
  t.mock.method(fs, 'statfsSync', (input: string) => Object.assign(realStatfs(input, { bigint: true }), { type: 0n }));
  assert.equal(captureDirIdentity(name).kind, 'uncertain');
  assert.equal(verifyDirIdentity(original).kind, 'uncertain');
  assert.equal(lockDomainKey(resource, () => ({ homedir: root })).kind, 'key');
});

for (const [caller, name] of [
  ['5A-3b project root', resource], ['5G-1a companion home', 'companion-skills-migration'],
]) {
  test(caller + ' refuses same-birthtime replacement with zero device or inode', t => {
    const root = fixture(t, mountedHfs);
    if (!snapshotVolume(root)) return t.skip('requires a known local identity source');
    const target = path.join(root, 'Protected');
    const lock = () => lockDomainKey(name, () => ({ homedir: root }));
    fs.mkdirSync(target);
    const before = captureDirIdentity(target);
    assert.ok(before.kind === 'directory');
    const held = lock();
    const native = fs.lstatSync;
    fs.renameSync(target, path.join(root, 'Old'));
    fs.mkdirSync(target);
    assert.notEqual(native(target, { bigint: true }).ino, before.identity.ino);
    let field: 'dev' | 'ino' = 'ino';
    t.mock.method(fs, 'lstatSync', (name: string) => Object.assign(native(name, { bigint: true }),
      name === target ? { [field]: 0n, birthtimeNs: before.identity.birthtimeNs } : {}));
    for (const missing of ['ino', 'dev'] as const) {
      field = missing;
      const incomplete: typeof before = { ...before, identity: { ...before.identity, [field]: 0n } };
      assert.equal(captureDirIdentity(target).kind, 'uncertain');
      assert.equal(verifyDirIdentity(before).kind, 'uncertain');
      assert.equal(verifyDirIdentity(incomplete).kind, 'uncertain');
      assert.deepEqual(lock(), held);
    }
  });
}

type View = { name: string; path: string; omitInode?: boolean };
type Report = {
  held: boolean; reason?: string; lockPath: string; view: string; snapshot: string; home: string; tmpdir: string;
};

function startWriter(t: TestContext, scratch: string, homedir: string, role: string, view: View) {
  const home = path.join(scratch, role + '-home');
  const temporary = path.join(scratch, role + '-tmp');
  fs.mkdirSync(home);
  fs.mkdirSync(temporary);
  const env = { HOME: home, USERPROFILE: home, TMPDIR: temporary, TEMP: temporary, TMP: temporary,
    LANG: 'zh_CN.UTF-8', TSX_DISABLE_CACHE: '1' };
  const writer = fileURLToPath(new URL('../test-support/fs-domain-lock-writer.ts', import.meta.url));
  const args = [...process.execArgv.filter(arg => !arg.startsWith('--test')), writer,
    scratch, homedir, role, view.name, view.path, String(view.omitInode ?? false)];
  const child = process.platform === 'win32'
    ? spawn(process.execPath, args, { env: { ...env, SystemRoot: process.env.SystemRoot } })
    : spawn('/usr/bin/env', ['-i', ...Object.entries(env).map(([key, value]) => key + '=' + value),
      process.execPath, ...args], { env: {} });
  child.stderr.pipe(process.stderr, { end: false });
  const exited = once(child, 'close');
  const report = Promise.race([
    once(createInterface({ input: child.stdout }), 'line').then(([line]) => JSON.parse(line) as Report),
    exited.then(([code]) => { throw new Error(role + ' exited before reporting (' + code + ')'); }),
  ]);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => undefined);
  });
  return { child, report, exited };
}

async function compareWriters(t: TestContext, scratch: string, project: string, views: [View, View]) {
  const homedir = path.join(scratch, 'os-account');
  fs.mkdirSync(homedir);
  const desktop = startWriter(t, scratch, homedir, 'desktop', views[0]);
  const left = await desktop.report;
  assert.equal(left.held, true);
  assert.equal(fs.existsSync(left.lockPath), true);
  let right: Report;
  try {
    const host = startWriter(t, scratch, homedir, 'host', views[1]);
    right = await host.report;
    host.child.stdin.end();
    assert.deepEqual(await host.exited, [0, null]);
  } finally {
    desktop.child.stdin.end();
  }
  assert.deepEqual(await desktop.exited, [0, null]);
  const publications = fs.readFileSync(path.join(project, 'publications'), 'utf8').trim().split('\n');
  t.diagnostic(JSON.stringify({ desktop: left, host: right, publications }));
  assert.notEqual(left.home, right.home);
  assert.notEqual(left.tmpdir, right.tmpdir);
  assert.equal(left.lockPath, right.lockPath);
  assert.equal(left.lockPath, path.join(homedir, '.cindy', '.locks', resource + '.lock'));
  assert.equal(right.held, false);
  assert.equal(right.reason, 'busy');
  assert.deepEqual(publications, ['desktop']);
  assert.equal(fs.existsSync(path.join(project, '.locks')), false);
  return [left, right];
}

test('Desktop and Host share one lock across separate environments and native views', { timeout: 5_000 }, async t => {
  const scratch = fixture(t);
  const project = path.join(scratch, 'Project');
  fs.mkdirSync(project);
  const dataView = path.join('/System/Volumes/Data', project);
  const useAlias = process.platform === 'darwin' && fs.existsSync(dataView);
  if (useAlias) {
    const left = fs.lstatSync(project, { bigint: true });
    const right = fs.lstatSync(dataView, { bigint: true });
    assert.equal(left.dev, right.dev);
    assert.equal(left.ino, right.ino);
    assert.notEqual(fs.realpathSync.native(project), fs.realpathSync.native(dataView));
  }
  const alias = useAlias ? dataView : project;
  t.diagnostic('native Data volume alias=' + useAlias);
  const [desktop, host] = await compareWriters(t, scratch, project,
    [{ name: project, path: project }, { name: alias, path: alias, omitInode: true }]);
  if (snapshotVolume(project)) assert.equal(desktop.snapshot, 'directory');
  assert.equal(host.snapshot, 'uncertain');
  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
  if (process.env.CINDY_TEST_SLOW_FS === '1') assert.ok(slow?.first.some((delay: number) => delay > 0));
  t.diagnostic('slow-fs ' + JSON.stringify(slow ?? null));
});

test('injected Windows drive and UNC views contend on one OS-account lock', { timeout: 5_000 }, async t => {
  const scratch = fixture(t);
  const project = path.join(scratch, 'Shared');
  fs.mkdirSync(project);
  const views = new Map([['Z:\\Shared', project], ['\\\\server\\share\\Shared', project]]);
  const [drive, unc] = [...views].map(([name, physical]) => ({ name, path: physical, omitInode: true }));
  const [desktop, host] = await compareWriters(t, scratch, project, [drive, unc]);
  assert.equal(desktop.view, 'Z:\\Shared');
  assert.equal(host.view, '\\\\server\\share\\Shared');
  assert.equal(desktop.snapshot, 'uncertain');
  assert.equal(host.snapshot, 'uncertain');
});
