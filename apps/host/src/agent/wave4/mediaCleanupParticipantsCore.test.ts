import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { captureSingletonLock } from '../platform-startup-barrier.js';
import { observeProfileSingleton } from '../profile-coexistence.js';
import { captureMediaCleanupParticipants, scanProfileWriters } from './mediaCleanupParticipantsCore.js';

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'media-participants-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const state = { held: false };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() {},
    async verifyRetirement(directory) {
      return { profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  t.after(async () => {
    occupancy.release();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  const lease = occupancy.admission;
  assert.ok(lease);
  const ledger = ownerDatabasePath(profile, 'A');
  fs.writeFileSync(ledger, '');
  const scans: number[][] = [];
  const documents: DocumentRegistration[] = [];
  const windows = {
    captureDocuments: () => ({ revision: 1, complete: true, documents }),
    captureWindowSet: () => () => {},
  };
  let admission: typeof lease | null = lease;
  const capture = (overrides: Partial<Parameters<typeof captureMediaCleanupParticipants>[0]> = {}) =>
    captureMediaCleanupParticipants({
      profile, ledger, owner: { dataOwnerId: 'A', ownerGeneration: 1 }, windows,
      admission: () => admission, scanWriters: async () => scans.shift() ?? [], ...overrides,
    });
  return { profile, ledger, lease, scans, capture, setAdmission(next: typeof lease | null) { admission = next; } };
}

test('an adopted profile with no other writer is complete and survives the post-confirmation rescan', async t => {
  const f = await fixture(t);
  const participants = await f.capture();
  const proof = participants.captureProfiles();
  assert.equal(proof.complete, true);
  assert.deepEqual(proof.profiles.map(item => [item.root, item.ledger]), [[f.profile, f.ledger]]);
  assert.equal(proof.profiles[0].openedLedger.ino, fs.lstatSync(f.ledger, { bigint: true }).ino);
  proof.assertExclusive();
  await participants.recheck();
  proof.assertCurrent();
});

test('a live Desktop writer at capture or at the post-confirmation rescan refuses the cleanup', async t => {
  const f = await fixture(t);
  f.scans.push([4242]);
  assert.equal((await f.capture()).captureProfiles().complete, false);
  const participants = await f.capture();
  f.scans.push([4243]);
  await assert.rejects(participants.recheck(), /PRECONDITION_FAILED/);
});

for (const change of ['instance record', 'singleton lock', 'lease replaced']) {
  test('a new writer signal after capture refuses every later check: ' + change, async t => {
    const f = await fixture(t);
    const participants = await f.capture();
    const proof = participants.captureProfiles();
    if (change === 'instance record') {
      fs.mkdirSync(path.join(f.profile, '.dev-instances'), { recursive: true });
      fs.writeFileSync(path.join(f.profile, '.dev-instances', '9999.json'), '{}');
    } else if (change === 'singleton lock') {
      fs.symlinkSync('host-9999', path.join(f.profile, 'SingletonLock'));
    } else {
      f.setAdmission({ ...f.lease });
    }
    assert.throws(() => proof.assertExclusive(), /PRECONDITION_FAILED/);
    assert.throws(() => proof.assertCurrent(), /PRECONDITION_FAILED/);
    await assert.rejects(participants.recheck(), /PRECONDITION_FAILED/);
  });
}

test('a missing lease, a ledger outside the profile and another profile are refused before any scan', async t => {
  const f = await fixture(t);
  let scanned = 0;
  const scanWriters = async () => { scanned++; return []; };
  f.setAdmission(null);
  await assert.rejects(f.capture({ scanWriters }), /PRECONDITION_FAILED/);
  f.setAdmission(f.lease);
  const other = path.join(path.dirname(f.profile), 'elsewhere.db');
  fs.writeFileSync(other, '');
  await assert.rejects(f.capture({ ledger: other, scanWriters }), /PRECONDITION_FAILED/);
  const bare = path.join(path.dirname(f.profile), 'bare');
  fs.mkdirSync(bare);
  await assert.rejects(f.capture({ profile: bare, ledger: path.join(bare, 'a.db'), scanWriters }), /PRECONDITION_FAILED/);
  assert.equal(scanned, 0);
});

test('the production scan exempts only the Host singleton holder of this profile', {
  skip: process.platform !== 'darwin', timeout: 10_000,
}, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'media-writers-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  const keeper = spawn(process.execPath, ['-e', "process.send('ready');setInterval(() => {}, 10000)"],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exited = once(keeper, 'exit');
  const lifetime = new AbortController();
  try {
    await once(keeper, 'message');
    const pid = keeper.pid!;
    fs.symlinkSync('fixture-' + pid, path.join(profile, 'SingletonLock'));
    observeProfileSingleton(profile, keeper, lifetime.signal, captureSingletonLock(profile, pid));
    assert.deepEqual(await scanProfileWriters(profile), []);
    lifetime.abort();
    assert.deepEqual(await scanProfileWriters(profile), [pid]);
    assert.equal(fs.readlinkSync(path.join(profile, 'SingletonLock')), 'fixture-' + pid);
  } finally {
    lifetime.abort();
    keeper.kill();
    await exited;
  }
});
