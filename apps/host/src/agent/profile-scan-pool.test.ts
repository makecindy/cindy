import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { profileRefusal } from '../../../desktop/src/main/managedProfileCheckCore.js';
import { openProfileScanPool } from './profile-scan-pool.js';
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

test('a thread that cannot start, crashes or stops leaves the whole check to the single-threaded scan', async t => {
  const root = largeProfile(t);
  const expected = originalFingerprint(root);
  for (const [name, source] of [['missing', null], ['crash', "throw new Error('broken')"], ['stop', "import('node:worker_threads').then(({ parentPort }) => parentPort.once('message', () => process.exit(0)))"]] as const) {
    const file = join(root, '..', `cindy-scan-${name}-${process.pid}.mjs`);
    if (source) writeFileSync(file, source);
    t.after(() => rmSync(file, { force: true }));
    const { scan, opened } = scanWith(root, pathToFileURL(file));
    assert.equal((await scan).fingerprint, expected, name);
    assert.deepEqual(opened.map(pool => pool.failed()), [true], name);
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
