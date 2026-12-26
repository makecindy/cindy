import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';

import { DEFAULT_GOAL_SETTINGS } from '../../../desktop/src/main/goal-host/settings.js';
import { cutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import { captureDomainAdmission } from '../assembly/domain-admission.js';
import { createSessionControlAdmission } from '../assembly/wiring/services.js';
import type { createHostMessageStore } from '../message-store.js';
import { acquireHostServiceLease } from '../runtime-lock.js';
import { createHostGoalRuntime } from './goal-runtime.js';
import { captureCutoverStartup, listenForServiceClient, startHostProfileCutover } from './production-cutover.js';
import type { WindowsCutoverPorts } from './windows-production-cutover.js';

const release = { version: '1.2.3', commit: 'a'.repeat(40), region: 'global' as const };
const symlinkSupported = { skip: process.platform === 'win32' };

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('unattended Host acquires serviceAdmission while keeping admission null and existing consumers unchanged', async t => {
  const root = tempDir(t, 'cindy-service-admission-');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const lease = acquireHostServiceLease(profile);
  assert.ok(lease.held);
  t.after(() => lease.release());

  const occupancy = await startHostProfileCutover(profile, undefined, '', () => false, lease.release, lease);
  t.after(() => occupancy.release());

  assert.equal(occupancy.admission, null);
  assert.ok(occupancy.serviceAdmission);
  assert.equal(occupancy.serviceAdmission.profile, fs.realpathSync.native(profile));
  const check = captureDomainAdmission(profile, occupancy.serviceAdmission);
  assert.doesNotThrow(() => check());

  const sessionControl = createSessionControlAdmission(
    occupancy.admission,
    () => ({ dataOwnerId: 'synthetic-owner', ownerGeneration: 1 }),
    () => () => undefined,
  );
  assert.equal(sessionControl, undefined);

  let standaloneChecks = 0;
  const goalRuntime = createHostGoalRuntime({
    admission: sessionControl,
    assertStandaloneWrite: occupancy.admission === null ? () => { standaloneChecks++; } : undefined,
    input: {
      profileHoldGeneration: () => 0,
      profileHoldReason: () => null,
      isTurnRunning: () => false,
      stop: async () => undefined,
      goalInputBlocked: () => false,
      schedulerQueue: () => ({ ensureQueueRestored: async () => false }),
      restoreSession: async () => undefined,
      withGoalTurn: async () => { throw new Error('unused'); },
    },
    getOwner: () => null,
    ownerStamp: () => ({ dataOwnerId: 'synthetic-owner', ownerGeneration: 1 }),
    isReady: () => false,
    getSession: () => undefined,
    pendingHandoff: { consume: async () => null, peek: async () => null },
    getDefaults: () => DEFAULT_GOAL_SETTINGS,
    publish: () => undefined,
    insertMessage: (() => { throw new Error('unused'); }) as unknown as ReturnType<typeof createHostMessageStore>,
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.ok(goalRuntime);
  assert.equal(standaloneChecks, 0);
  const localModeCutover = occupancy.admission ? { enabled: true } : null;
  assert.equal(localModeCutover, null);
});

test('serviceAdmission matches canonical profile through a symlink and rejects repointing', symlinkSupported, async t => {
  const root = tempDir(t, 'cindy-service-symlink-');
  const realProfile = path.join(root, 'real-profile');
  const otherProfile = path.join(root, 'other-profile');
  const linkProfile = path.join(root, 'link-profile');
  fs.mkdirSync(realProfile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(otherProfile, { recursive: true, mode: 0o700 });
  fs.symlinkSync(realProfile, linkProfile);

  const lease = acquireHostServiceLease(linkProfile);
  assert.ok(lease.held);
  t.after(() => lease.release());

  const occupancy = await startHostProfileCutover(linkProfile, undefined, '', () => false, lease.release, lease);
  t.after(() => occupancy.release());

  assert.equal(occupancy.admission, null);
  assert.ok(occupancy.serviceAdmission);
  assert.equal(occupancy.serviceAdmission.profile, fs.realpathSync.native(realProfile));
  const checkByLink = captureDomainAdmission(linkProfile, occupancy.serviceAdmission);
  const checkByReal = captureDomainAdmission(realProfile, occupancy.serviceAdmission);
  assert.doesNotThrow(() => checkByLink());
  assert.doesNotThrow(() => checkByReal());

  fs.unlinkSync(linkProfile);
  fs.symlinkSync(otherProfile, linkProfile);
  assert.throws(() => checkByLink(), error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');
  assert.throws(() => checkByReal(), error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');
});

test('ordinary, dev, and handover startups never receive serviceAdmission and invalid service leases fail closed', async t => {
  const root = tempDir(t, 'cindy-service-none-');
  const ordinaryProfile = path.join(root, 'ordinary');
  const devProfile = path.join(root, 'dev');
  const handoverProfile = path.join(root, 'handover');
  fs.mkdirSync(ordinaryProfile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(devProfile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(handoverProfile, { recursive: true, mode: 0o700 });

  const ordinary = await startHostProfileCutover(ordinaryProfile, undefined, '', () => false, () => undefined);
  t.after(() => ordinary.release());
  assert.equal(ordinary.admission, null);
  assert.equal(ordinary.serviceAdmission, null);

  const devStartup = await captureCutoverStartup(devProfile, false);
  const dev = await startHostProfileCutover(devProfile, devStartup, '', () => false, () => undefined);
  t.after(() => dev.release());
  assert.equal(dev.admission, null);
  assert.equal(dev.serviceAdmission, null);

  const lease = acquireHostServiceLease(handoverProfile);
  assert.ok(lease.held);
  let handoverReleased = 0;
  await assert.rejects(
    startHostProfileCutover(
      handoverProfile,
      { linux: { paths: { target: handoverProfile } } } as never,
      '',
      () => false,
      () => { handoverReleased++; lease.release(); },
      lease,
    ),
    error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
  );
  assert.equal(handoverReleased, 1);

  const staleProfile = path.join(root, 'stale');
  fs.mkdirSync(staleProfile, { recursive: true, mode: 0o700 });
  const staleLease = acquireHostServiceLease(staleProfile);
  assert.ok(staleLease.held);
  staleLease.release();
  let staleReleased = 0;
  await assert.rejects(
    startHostProfileCutover(staleProfile, undefined, '', () => false, () => { staleReleased++; }, staleLease),
    error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
  );
  assert.equal(staleReleased, 1);

  const wrongLockProfile = path.join(root, 'wrong-lock');
  fs.mkdirSync(wrongLockProfile, { recursive: true, mode: 0o700 });
  const otherLease = acquireHostServiceLease(ordinaryProfile);
  assert.ok(otherLease.held);
  t.after(() => otherLease.release());
  let wrongReleased = 0;
  await assert.rejects(
    startHostProfileCutover(wrongLockProfile, undefined, '', () => false, () => { wrongReleased++; }, otherLease),
    error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
  );
  assert.equal(wrongReleased, 1);
});

test('serviceAdmission rejects immediately when the service lock is released, unlinked, replaced, or occupancy is released', async t => {
  const root = tempDir(t, 'cindy-service-revoke-');

  const p1 = path.join(root, 'released');
  fs.mkdirSync(p1, { recursive: true, mode: 0o700 });
  const l1 = acquireHostServiceLease(p1);
  assert.ok(l1.held);
  const o1 = await startHostProfileCutover(p1, undefined, '', () => false, l1.release, l1);
  t.after(() => o1.release());
  const c1 = captureDomainAdmission(p1, o1.serviceAdmission);
  c1();
  l1.release();
  assert.throws(() => c1(), error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');

  const p2 = path.join(root, 'unlinked');
  fs.mkdirSync(p2, { recursive: true, mode: 0o700 });
  const l2 = acquireHostServiceLease(p2);
  assert.ok(l2.held);
  t.after(() => l2.release());
  const o2 = await startHostProfileCutover(p2, undefined, '', () => false, l2.release, l2);
  t.after(() => o2.release());
  const c2 = captureDomainAdmission(p2, o2.serviceAdmission);
  c2();
  fs.unlinkSync(l2.lockPath);
  assert.throws(() => c2(), error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');

  const p3 = path.join(root, 'replaced');
  fs.mkdirSync(p3, { recursive: true, mode: 0o700 });
  const l3 = acquireHostServiceLease(p3);
  assert.ok(l3.held);
  t.after(() => l3.release());
  const o3 = await startHostProfileCutover(p3, undefined, '', () => false, l3.release, l3);
  t.after(() => o3.release());
  const c3 = captureDomainAdmission(p3, o3.serviceAdmission);
  c3();
  const replacement = path.join(p3, 'replacement.db');
  fs.writeFileSync(replacement, 'replaced');
  fs.renameSync(replacement, l3.lockPath);
  assert.throws(() => c3(), error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');

  const p4 = path.join(root, 'occupancy-released');
  fs.mkdirSync(p4, { recursive: true, mode: 0o700 });
  const l4 = acquireHostServiceLease(p4);
  assert.ok(l4.held);
  t.after(() => l4.release());
  const o4 = await startHostProfileCutover(p4, undefined, '', () => false, l4.release, l4);
  const c4 = captureDomainAdmission(p4, o4.serviceAdmission);
  c4();
  o4.release();
  assert.throws(() => c4(), error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED');
});

test('listenForServiceClient shares the same symlink-safe service lock validation', symlinkSupported, async t => {
  const root = tempDir(t, 'cindy-service-listen-');
  const realProfile = path.join(root, 'real');
  const linkProfile = path.join(root, 'link');
  fs.mkdirSync(realProfile, { recursive: true, mode: 0o700 });
  fs.symlinkSync(realProfile, linkProfile);

  const lease = acquireHostServiceLease(linkProfile);
  assert.ok(lease.held);
  t.after(() => lease.release());
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:35222', pid: process.pid, ...release };
  const close = await listenForServiceClient(linkProfile, lease, endpoint, randomUUID(), () => undefined);
  await close();

  lease.release();
  assert.throws(
    () => listenForServiceClient(linkProfile, lease, endpoint, randomUUID(), () => undefined),
    error => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
  );
});

test('handover startup acquires admission and keeps serviceAdmission null', async t => {
  const root = tempDir(t, 'cindy-service-handover-');
  const profile = path.join(root, 'profile');
  const drizzle = path.join(root, 'drizzle');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(drizzle, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profile, 'settings.json'), '{"theme":"dark"}');
  const receipt = path.join(profile, 'handover-reboot.sqlite');
  let boot = 'win32:11111111-1111-4111-8111-111111111111';
  const machine = '2'.repeat(64);
  const rdb = new DatabaseSync(receipt);
  const stat = fs.lstatSync(receipt, { bigint: true });
  rdb.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
  rdb.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)')
    .run(randomBytes(24).toString('hex'), boot, cutoverScope(profile), [stat.dev, stat.ino, stat.birthtimeNs].join('/'), 'example', 1);
  rdb.close();
  let sampleStarted = Date.now() - 60_000;
  const ports: WindowsCutoverPorts = {
    async boot() { return { boot, machine }; },
    async acquire(target) {
      assert.equal(target, profile);
      const controller = new AbortController();
      return {
        singletonPid: 88,
        signal: controller.signal,
        assertCurrent() {},
        async release() { controller.abort(); },
      };
    },
    async inspect(target, pid) {
      assert.equal(target, profile);
      assert.equal(pid, 88);
      return { started: sampleStarted, bootType: 0, singleton: '234567', writers: [] };
    },
  };
  const first = await captureCutoverStartup(profile, true, { enabled: true, ports });
  await assert.rejects(
    startHostProfileCutover(profile, first, drizzle, () => false, () => undefined),
    error => error instanceof AdmissionError && error.code === 'WRITER_RESTART_REQUIRED',
  );
  boot = 'win32:22222222-2222-4222-8222-222222222222';
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  sampleStarted = Date.now() - 1_000;
  const second = await captureCutoverStartup(profile, true, { enabled: true, ports });
  const occupancy = await startHostProfileCutover(profile, second, drizzle, () => false, () => undefined);
  t.after(() => occupancy.release());
  assert.ok(occupancy.admission);
  assert.equal(occupancy.serviceAdmission, null);
});
