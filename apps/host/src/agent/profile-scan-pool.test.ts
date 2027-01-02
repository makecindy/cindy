import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { initLogger } from '../../../desktop/src/main/logger.js';
import { profileRefusal } from '../../../desktop/src/main/managedProfileCheckCore.js';
import { HOST_PACKAGE_NODE_WORKERS } from '../../scripts/host-package-inputs.js';
import { openProfileScanPool, PROFILE_SCAN_WORKER } from './profile-scan-pool.js';
import { scanSharedProfile } from './retirement-coordinator.js';

const FOLDERS = 60;
const FILES = 40;

function largeProfile(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cindy-profile-scan-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (let folder = 0; folder < FOLDERS; folder++) {
    const path = join(root, ['owners/a/ghosts', 'node-runtime', 'python-runtime'][folder % 3]!, `part ${folder % 7}`, `库-${folder}`, 'lib');
    mkdirSync(path, { recursive: true });
    for (let file = 0; file < FILES; file++) writeFileSync(join(path, `"${file}" é.js`.replaceAll('"', process.platform === 'win32' ? "'" : '"')), 'x'.repeat(file));
  }
  mkdirSync(join(root, 'empty', 'nested'), { recursive: true });
  mkdirSync(join(root, 'owners/a/dialogues/today'), { recursive: true });
  writeFileSync(join(root, 'owners/a/dialogues/today/mine.txt'), 'user file');
  writeFileSync(join(root, 'node-runtime/.DS_Store'), 'finder');
  writeFileSync(join(root, 'settings.json'), '{}');
  const backups = join(root, 'skillhub/backups/a/b');
  mkdirSync(backups, { recursive: true });
  symlinkSync(join(root, 'empty'), join(backups, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(backups, 'zz.txt'), 'after the link');
  return root;
}

function originalFingerprint(root: string) {
  const hash = createHash('sha256').update('shared-profile-business-state-v3\0');
  const visit = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (name === '.DS_Store' || path === join(root, 'owners/a/dialogues/today')) continue;
      const stat = lstatSync(path, { bigint: true });
      hash.update(JSON.stringify([path, String(stat.ino), String(stat.birthtimeNs), String(stat.mode),
        ...(stat.isFile() ? [String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)] : [])]));
      if (stat.isSymbolicLink()) hash.update(JSON.stringify(['recorded-link', path, readlinkSync(path, 'buffer').toString('base64')]));
      if (stat.isDirectory()) visit(path);
    }
  };
  visit(root);
  return hash.digest('hex');
}

function scanWith(root: string, file?: URL) {
  const opened: Array<ReturnType<typeof openProfileScanPool>> = [];
  const scan = scanSharedProfile(root, true, undefined, undefined, undefined, (profile, hostOwned) => {
    const pool = openProfileScanPool(profile, hostOwned, file);
    opened.push(pool);
    return pool;
  });
  return { scan, opened };
}

test('threads produce exactly the fingerprint the single-threaded scan has always produced', async t => {
  const root = largeProfile(t);
  const { scan, opened } = scanWith(root);
  assert.equal((await scan).fingerprint, originalFingerprint(root));
  assert.deepEqual(opened.map(pool => pool.failed()), [false], 'the threads did the work');
});

test('before takeover, threaded scan skips single-link .DS_Store files and matches single-threaded scan', async t => {
  const root = largeProfile(t);
  const before = await scanSharedProfile(root, false, undefined, undefined, undefined, (profile, hostOwned) => openProfileScanPool(profile, hostOwned));
  writeFileSync(join(root, 'python-runtime', 'part 2', '库-2', 'lib', '.DS_Store'), 'finder');
  writeFileSync(join(root, 'node-runtime', '.DS_Store'), 'finder-updated');
  const after = await scanSharedProfile(root, false, undefined, undefined, undefined, (profile, hostOwned) => openProfileScanPool(profile, hostOwned));
  assert.equal(after.fingerprint, before.fingerprint);
});

test('after takeover no thread is sent into the remote desktop service folder', async t => {
  const root = largeProfile(t);
  const without = (await scanWith(root).scan).fingerprint;
  const service = join(root, 'remote-desktop-service');
  mkdirSync(join(service, 'versions', '0.1.1'), { recursive: true });
  writeFileSync(join(service, 'versions', '0.1.1', 'daemon.mjs'), 'service');
  const asked: string[] = [];
  const { fingerprint } = await scanSharedProfile(root, true, undefined, undefined, undefined, (profile, hostOwned) => {
    const pool = openProfileScanPool(profile, hostOwned);
    return { ...pool, scan: folder => { asked.push(folder); return pool.scan(folder); } };
  });
  assert.ok(asked.length > 0);
  assert.deepEqual(asked.filter(folder => folder.startsWith(service)), []);
  assert.equal(fingerprint, without);
});

test('a thread that cannot start, crashes or stops leaves the whole check to the single-threaded scan', async t => {
  const root = largeProfile(t);
  const expected = originalFingerprint(root);
  const logDir = mkdtempSync(join(tmpdir(), 'cindy-profile-scan-log-'));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  initLogger({ isDev: false, level: 'info', logDir });
  const fallbacks = () => readdirSync(logDir).filter(name => name.startsWith('main-')).map(name => readFileSync(join(logDir, name), 'utf8')).join('').split('fell back to one thread').length - 1;
  let logged = 0;
  for (const [name, source] of [['missing', null], ['crash', "throw new Error('broken')"], ['stop', "import('node:worker_threads').then(({ parentPort }) => parentPort.once('message', () => process.exit(0)))"]] as const) {
    const file = join(root, '..', `cindy-scan-${name}-${process.pid}.mjs`);
    if (source) writeFileSync(file, source);
    t.after(() => rmSync(file, { force: true }));
    const { scan, opened } = scanWith(root, pathToFileURL(file));
    assert.equal((await scan).fingerprint, expected, name);
    assert.deepEqual(opened.map(pool => pool.failed()), [true], name);
    // real-wait: the log line reaches the real file through a real stream
    for (const deadline = Date.now() + 5_000; fallbacks() === logged && Date.now() < deadline;) await delay(20);
    assert.equal(fallbacks(), ++logged, `${name}: the log says one thread did the work`);
  }
});

test('an unlisted link deep inside a large profile is still refused at its own path', async t => {
  const root = largeProfile(t);
  const link = join(root, 'python-runtime', 'part 2', '库-2', 'lib', 'outside');
  symlinkSync(tmpdir(), link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(scanWith(root).scan, error => {
    assert.equal((error as { code?: string }).code, 'HANDOVER_UNVERIFIED');
    assert.equal(profileRefusal(error).path, link);
    return true;
  });
});

test('a change deep inside a large profile changes the fingerprint', async t => {
  const root = largeProfile(t);
  const before = (await scanWith(root).scan).fingerprint;
  const added = join(root, 'node-runtime', 'part 1', '库-1', 'lib', 'added.js');
  writeFileSync(added, 'new');
  assert.notEqual((await scanWith(root).scan).fingerprint, before);
  rmSync(added);
  assert.equal((await scanWith(root).scan).fingerprint, before);
});

test('a packaged Host finds its scan thread under the name the package gives it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cindy-scan-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outfile = join(root, 'host.mjs');
  await build({ entryPoints: [fileURLToPath(new URL('./profile-scan-pool.ts', import.meta.url))], outfile, platform: 'node', format: 'esm', bundle: true });
  const installed = await import(pathToFileURL(outfile).href) as { PROFILE_SCAN_WORKER: URL };
  assert.deepEqual(HOST_PACKAGE_NODE_WORKERS.filter(([entry]) => entry.endsWith('/' + basename(PROFILE_SCAN_WORKER.pathname))).map(([, name]) => name),
    [basename(installed.PROFILE_SCAN_WORKER.pathname)]);
});
