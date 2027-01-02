import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { readDesktopProcessIdentity } from '../../../../desktop/src/main/desktopProcessIdentity.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { createMaintenanceEvidenceStore, type MaintenanceGeneration, type MaintenanceMachine } from '../../maintenance-exit-proof.js';
import { classifyLeftoverReceipt, type BoundReceipt } from '../../maintenance-launch.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';
import { createHostMaintenanceBridge, readMaintenanceProfileIdentity, type SupervisedHostMaintenanceSession } from './hostMaintenanceBootstrapCore.js';
import { createMaintenanceDrain, type MaintenanceActivity } from '../../maintenance-drain.js';
import { installDevRenumbering } from '../../test-support/renumber-dev.js';

const idleActivity: MaintenanceActivity = {
  turn: () => 0,
  'queue-write': () => 0,
  interaction: () => 0,
  scheduler: () => 0,
  terminal: () => 0,
  background: () => 0,
  pi: () => 0,
  collaboration: () => 0,
  ghost: () => 0,
  slot: () => 0,
  remote: () => 0,
};

const OWNER_ID = 'owner-st-dev';
const BOT_ID = 'bot-st-dev';

function writeWorkspaceReceipt(ownerRoot: string, receiptId: string, registrar: { pid: number; startedAtMs: number; executablePath: string }, processToken: string) {
  const dir = path.join(ownerRoot, 'workspace-migrations');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${createHash('sha256').update(BOT_ID).digest('hex')}.json`);
  const record = {
    version: 1,
    id: receiptId,
    botId: BOT_ID,
    pid: registrar.pid,
    processToken,
    processIdentity: { startedAtMs: registrar.startedAtMs, executablePath: registrar.executablePath },
    phase: 'switching',
    backupRemaining: false,
  };
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  return record;
}

async function setupFixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maint-profile-id-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = path.join(root, 'profile');
  const evidenceDir = path.join(root, 'evidence');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const ownerRoot = ownerScopedPath(profileDir, OWNER_ID);
  fs.mkdirSync(ownerRoot, { recursive: true, mode: 0o700 });

  const live = await readDesktopProcessIdentity(process.pid);
  assert.ok(live);
  const oldHost = {
    pid: process.pid + 40_000,
    startedAtMs: Math.max(1, live.startedAtMs - 10_000),
    executablePath: live.executablePath,
    instanceId: randomUUID(),
  };
  const nextHost = {
    pid: process.pid,
    startedAtMs: live.startedAtMs,
    executablePath: live.executablePath,
    instanceId: randomUUID(),
  };
  const receiptId = randomUUID();
  const processToken = `maintenance-v1:${randomUUID()}`;
  const persisted = writeWorkspaceReceipt(ownerRoot, receiptId, oldHost, processToken);
  const store = createMaintenanceEvidenceStore(evidenceDir, async () => {}, async () => {});
  const boot1: MaintenanceMachine = { machineId: 'machine-a', bootId: 'boot-1' };
  const boot2: MaintenanceMachine = { machineId: 'machine-a', bootId: 'boot-2' };

  return { root, profileDir, evidenceDir, ownerRoot, oldHost, nextHost, receiptId, processToken, persisted, store, boot1, boot2 };
}

test('maintenance cold-start recovery survives a reboot st_dev change and rejects a replaced profile directory',
  { skip: process.platform === 'win32' }, async t => {
    const f = await setupFixture(t);
    const dev = await installDevRenumbering(t, f.profileDir);
    const profileIdentityBefore = readMaintenanceProfileIdentity(f.profileDir);
    const target: MaintenanceTarget = {
      host: f.oldHost,
      ownerGeneration: 1,
      receipt: {
        profileIdentity: profileIdentityBefore,
        ownerId: OWNER_ID,
        botId: BOT_ID,
        receiptId: f.receiptId,
        registrar: f.oldHost,
      },
    };
    const observer1 = randomUUID();
    await f.store.register(target, f.boot1, observer1, f.processToken);

    dev.bump([f.profileDir]);

    const recoveredEvents: string[] = [];
    const heldEvents: string[] = [];
    let bound: readonly BoundReceipt[] = [];
    await f.store.launchInitial(async bind => {
      bound = await bind(f.nextHost, 2, randomUUID());
    }, {
      machine: f.boot2,
      prove: async () => 'full-boot',
      classify: leftover => classifyLeftoverReceipt(
        [f.persisted],
        new Set(),
        () => ({ profileIdentity: readMaintenanceProfileIdentity(f.profileDir), ownerId: OWNER_ID }),
        [f.nextHost.executablePath],
        leftover,
      ),
      retired() {},
      recovered(items) { recoveredEvents.push(...items.map(item => item.receipt)); },
      held(items) { heldEvents.push(...items.map(item => item.receipt)); },
    });

    assert.equal(heldEvents.length, 0, 'receipt must not be held after st_dev change');
    assert.equal(recoveredEvents.length, 1);
    assert.equal(bound.length, 1);

    const supervised: SupervisedHostMaintenanceSession = {
      instanceId: f.nextHost.instanceId,
      observerId: bound[0]!.stamp.observer,
      evidenceDir: f.evidenceDir,
      machine: f.boot2,
      registrarToken: f.processToken,
      boundReceipts: bound,
      boundRegistrarTokens: { [f.receiptId]: f.processToken },
      store: f.store,
      async registerReceipt() { throw new Error('unused'); },
      async discardReceipt() { return false; },
      async prepareRestart() { throw new Error('unused'); },
      async cancelRestart() {},
      async commitRestart() {},
    };
    const bridge = createHostMaintenanceBridge({
      profileDir: f.profileDir,
      instanceId: f.nextHost.instanceId,
      supervised,
      drain: createMaintenanceDrain(idleActivity, () => {}),
      readOwnerStamp: () => ({ dataOwnerId: OWNER_ID, ownerGeneration: 2 }),
      isCurrentOwner: () => true,
      stopThisInstance() {},
    });
    const result = await bridge.openDatabasePorts(OWNER_ID).checkMaintenance!(f.persisted);
    assert.equal(result, undefined);

    const f2 = await setupFixture(t);
    const target2: MaintenanceTarget = {
      host: f2.oldHost,
      ownerGeneration: 1,
      receipt: {
        profileIdentity: readMaintenanceProfileIdentity(f2.profileDir),
        ownerId: OWNER_ID,
        botId: BOT_ID,
        receiptId: f2.receiptId,
        registrar: f2.oldHost,
      },
    };
    await f2.store.register(target2, f2.boot1, randomUUID(), f2.processToken);
    fs.renameSync(f2.profileDir, f2.profileDir + '.orig');
    fs.mkdirSync(f2.profileDir, { mode: 0o700 });
    writeWorkspaceReceipt(ownerScopedPath(f2.profileDir, OWNER_ID), f2.receiptId, f2.oldHost, f2.processToken);

    const heldReplaced: string[] = [];
    const recoveredReplaced: string[] = [];
    await f2.store.launchInitial(async bind => {
      await bind(f2.nextHost, 2, randomUUID());
    }, {
      machine: f2.boot2,
      prove: async () => 'full-boot',
      classify: leftover => classifyLeftoverReceipt(
        [f2.persisted],
        new Set(),
        () => ({ profileIdentity: readMaintenanceProfileIdentity(f2.profileDir), ownerId: OWNER_ID }),
        [f2.nextHost.executablePath],
        leftover,
      ),
      retired() {},
      recovered(items) { recoveredReplaced.push(...items.map(item => item.receipt)); },
      held(items) { heldReplaced.push(...items.map(item => item.receipt)); },
    });
    assert.equal(recoveredReplaced.length, 0);
    assert.equal(heldReplaced.length, 1);
  });

test('maintenance cold-start recovery accepts a legacy dev:ino receipt on the same dev',
  { skip: process.platform === 'win32' }, async t => {
    const f = await setupFixture(t);
    const opened = openMaintenanceDirectory(f.profileDir);
    const legacyIdentity = opened.identity;
    opened.close();
    const target: MaintenanceTarget = {
      host: f.oldHost,
      ownerGeneration: 1,
      receipt: {
        profileIdentity: legacyIdentity,
        ownerId: OWNER_ID,
        botId: BOT_ID,
        receiptId: f.receiptId,
        registrar: f.oldHost,
      },
    };
    await f.store.register(target, f.boot1, randomUUID(), f.processToken);

    const recoveredEvents: string[] = [];
    const heldEvents: string[] = [];
    let bound: readonly BoundReceipt[] = [];
    await f.store.launchInitial(async bind => {
      bound = await bind(f.nextHost, 2, randomUUID());
    }, {
      machine: f.boot2,
      prove: async () => 'full-boot',
      classify: leftover => classifyLeftoverReceipt(
        [f.persisted],
        new Set(),
        () => ({ profileIdentity: readMaintenanceProfileIdentity(f.profileDir), legacyProfileIdentity: legacyIdentity, ownerId: OWNER_ID }),
        [f.nextHost.executablePath],
        leftover,
      ),
      retired() {},
      recovered(items) { recoveredEvents.push(...items.map(item => item.receipt)); },
      held(items) { heldEvents.push(...items.map(item => item.receipt)); },
    });

    assert.equal(heldEvents.length, 0);
    assert.equal(recoveredEvents.length, 1);
    assert.equal(bound.length, 1);
    assert.equal(bound[0]!.target.receipt.profileIdentity, legacyIdentity);

    const supervised: SupervisedHostMaintenanceSession = {
      instanceId: f.nextHost.instanceId,
      observerId: bound[0]!.stamp.observer,
      evidenceDir: f.evidenceDir,
      machine: f.boot2,
      registrarToken: f.processToken,
      boundReceipts: bound,
      boundRegistrarTokens: { [f.receiptId]: f.processToken },
      store: f.store,
      async registerReceipt() { throw new Error('unused'); },
      async discardReceipt() { return false; },
      async prepareRestart() { throw new Error('unused'); },
      async cancelRestart() {},
      async commitRestart() {},
    };
    const bridge = createHostMaintenanceBridge({
      profileDir: f.profileDir,
      instanceId: f.nextHost.instanceId,
      supervised,
      drain: createMaintenanceDrain(idleActivity, () => {}),
      readOwnerStamp: () => ({ dataOwnerId: OWNER_ID, ownerGeneration: 2 }),
      isCurrentOwner: () => true,
      stopThisInstance() {},
    });
    assert.equal(await bridge.openDatabasePorts(OWNER_ID).checkMaintenance!(f.persisted), undefined);
  });
