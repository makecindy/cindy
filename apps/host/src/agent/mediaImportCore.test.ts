import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { captureHostMediaWriter } from './media-invocation-runtime.js';
import { createHostImageImport } from './mediaImportCore.js';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-media-import-home-')));
process.env.HOME = process.env.USERPROFILE = home;
process.once('exit', () => { fs.rmSync(home, { recursive: true, force: true }); });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-media-import-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ssh = path.join(home, '.ssh'), notes = path.join(home, 'notes');
  t.after(() => { for (const dir of [ssh, notes]) fs.rmSync(dir, { recursive: true, force: true }); });
  const [profile, work, outside] = [path.join(root, 'profile'), path.join(root, 'work'), path.join(root, 'outside'), ssh, notes].map(dir => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'shot.png'), PNG);
    return dir;
  });
  const ownerId = 'fixture-import-owner';
  configureUserDataDir(profile);
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  cleanup.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, ownerId);
  cleanup.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const state = { guest: false, live: true, held: false, holds: 0, asked: [] as string[], allow: async () => true };
  const publish = createHostImageImport({
    mimeForExt: hostBlobStore.mimeForExt,
    ingestMedia: hostMediaIngest.ingestMedia,
    captureMediaRefCompensationScope: hostMediaJournal.captureMediaRefCompensationScope,
    captureWriter: () => captureHostMediaWriter(() => state.holds, () => {
      if (state.held) throw Object.assign(new Error('fixture profile is held'), { code: 'PROFILE_HELD' });
    }),
    isGuestTurn: () => state.guest,
  });
  const run = (file: string, workingDir = work) => publish(file, { sessionId: 'task', workingDir }, {
    isCurrent: () => state.live,
    authorize: async file => {
      state.asked.push(file);
      return await state.allow() ? { allowed: true } : { allowed: false, reason: 'fixture denied' };
    },
  });
  const refs = () => db.prepare('SELECT ref_id FROM media_refs').all().length;
  return { state, run, refs, inside: 'shot.png', outside: path.join(outside, 'shot.png'), work, ssh, notes };
}

async function refusedAsSensitive(f: Awaited<ReturnType<typeof fixture>>, attempts: [file: string, workingDir?: string][]) {
  const before = f.refs();
  for (const attempt of attempts) {
    const refused = await f.run(...attempt);
    assert.equal(refused.errorCode, 'PERMISSION_DENIED', attempt.join(' in '));
    assert.match(String(refused.message), /登录或系统资料/);
  }
  assert.deepEqual(f.state.asked, []);
  assert.equal(f.refs(), before);
}

test('the owner imports from the working directory without a prompt and from elsewhere after approval', async t => {
  const f = await fixture(t);
  const inside = await f.run(f.inside);
  assert.equal(inside.ok, true, JSON.stringify(inside));
  assert.deepEqual(fs.readFileSync(hostBlobStore.resolveSafe(String(inside.url)).absPath), PNG);
  assert.deepEqual(f.state.asked, []);
  assert.equal(f.refs(), 1);
  assert.equal((await f.run(f.outside)).ok, true);
  assert.deepEqual(f.state.asked, [f.outside]);
  f.state.allow = async () => false;
  const denied = await f.run(f.outside);
  assert.deepEqual([denied.errorCode, denied.message], ['PERMISSION_DENIED', 'fixture denied']);
});

test('a guest imports from the working directory only, even when the task has full access', async t => {
  const f = await fixture(t);
  f.state.guest = true;
  assert.equal((await f.run(f.inside)).ok, true);
  const refused = await f.run(f.outside);
  assert.equal(refused.errorCode, 'PERMISSION_DENIED');
  assert.match(String(refused.message), /访客只能导入任务工作目录/);
  assert.deepEqual(f.state.asked, []);
  fs.symlinkSync(f.outside, path.join(f.work, 'link.png'));
  assert.equal((await f.run('link.png')).errorCode, 'PERMISSION_DENIED');
  assert.equal(f.refs(), 1);
});

test('a guest turn or a retired task that arrives during approval cancels the import', async t => {
  const f = await fixture(t);
  for (const change of [() => { f.state.guest = true; }, () => { f.state.guest = false; f.state.live = false; }]) {
    f.state.guest = false;
    f.state.live = true;
    f.state.allow = async () => { change(); return true; };
    assert.equal((await f.run(f.outside)).errorCode, 'PERMISSION_DENIED');
  }
  assert.equal(f.refs(), 0);
});

test('nothing is imported while the desktop app holds the profile, or when it held it during the import', async t => {
  const f = await fixture(t);
  f.state.held = true;
  const held = await f.run(f.inside);
  assert.deepEqual([held.errorCode, held.message], ['PROFILE_HELD', 'fixture profile is held']);
  f.state.held = false;
  f.state.allow = async () => { f.state.holds += 1; return true; };
  assert.equal((await f.run(f.outside)).errorCode, 'PERMISSION_DENIED');
  assert.equal(f.refs(), 0);
  f.state.allow = async () => true;
  assert.equal((await f.run(f.outside)).ok, true);
  assert.equal(f.refs(), 1);
});

test('sign-in and system locations are refused before anyone is asked', async t => {
  const f = await fixture(t);
  fs.symlinkSync(f.ssh, path.join(f.work, 'keys'), 'junction');
  await refusedAsSensitive(f, [[path.join(f.ssh, 'shot.png')], ['keys/shot.png'], ['shot.png', f.ssh], ['.ssh/shot.png', home]]);
});

test('a sign-in folder that was moved away behind a link stays closed at its new place', async t => {
  const f = await fixture(t);
  const moved = path.join(f.notes, 'moved');
  assert.equal((await f.run('shot.png', f.notes)).ok, true);
  fs.renameSync(f.ssh, moved);
  fs.symlinkSync(moved, f.ssh, 'junction');
  await refusedAsSensitive(f, [[path.join(moved, 'shot.png')], [path.join(f.ssh, 'shot.png')], ['moved/shot.png', f.notes], ['shot.png', moved]]);
  assert.equal((await f.run('shot.png', f.notes)).ok, true);
  assert.equal(f.refs(), 1);
});
