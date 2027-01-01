import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { readHostEndpoint } from '../control.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  LOCAL_OWNER,
  needsObserver,
  hostDir,
  controlledDrainChild,
  CH_WS_STATUS,
  CH_WS_CHOOSE,
  CH_WS_SCHEDULE,
  CH_WS_CANCEL,
  CH_WS_RESTART,
  realMainArgs,
  controlledChildArgs,
  dedicatedHostProfile,
  buildIsolatedHostEnv,
  prepareLocalProfileSession,
  waitForRuntimeState,
  watchRealHost,
  REAL_HOST_STEP_TIMEOUT_MS,
  connectRealHostClient,
  seedLocalBuddyWorkspace,
  workspaceJournalFiles,
  awaitFilePresent,
  awaitCondition,
  publishProbeChallenge,
  writeEarlyDescendantProbe,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

test('a cold start holds a crashed registration while a surviving descendant may still write the source, keeps controlled restarts working meanwhile, and recovers it with that write after a full reboot', { skip: needsObserver, timeout: 420_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-survivor-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const step = watchRealHost(t, profileDir, 'real Host');
  const targetParent = path.join(root, 'ws-dest-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const botId = 'bot-cold-survivor';
  const sourceWorkspace = path.join(ownerScopedPath(profileDir, LOCAL_OWNER), 'bots', botId, 'workspace');
  const observationPath = path.join(root, 'survivor.json');
  const challengePath = path.join(root, 'survivor-challenge');
  const donePath = path.join(root, 'survivor-done');
  const probe = writeEarlyDescendantProbe({
    root,
    observationPath,
    challengePath,
    answerPath: path.join(sourceWorkspace, 'late-write.json'),
    donePath,
    lifetimeMs: 240_000,
  });
  t.after(async () => {
    fs.rmSync(observationPath, { force: true });
    await awaitFilePresent(donePath, 5_000);
  });
  const firstBoot = { machineId: 'survivor-machine', bootId: 'os-boot:first' };

  const registrarSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probe), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    machine: firstBoot,
    windowPublicKeySpki: spki,
    timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
    maintenanceExitTimeoutMs: 3_000,
  });
  t.after(() => registrarSupervisor.dispose());
  const host1 = await step('start the first Host', () => registrarSupervisor.startInitialHost());
  await step('first Host ready', (signal) => waitForRuntimeState(profileDir, host1.instanceId, ['ready'], undefined, signal), { watchRunning: true });
  assert.equal(seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId), sourceWorkspace);
  assert.equal(await awaitFilePresent(observationPath, 10_000), true);
  const survivor = JSON.parse(fs.readFileSync(observationPath, 'utf8')) as { parent: number; pid: number };
  assert.equal(survivor.parent, host1.pid);
  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });
  const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const expectedTarget = picked.body.result!.preview!.target;
  const scheduled = await client.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
    { botId, grantId: picked.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  const [markerPath] = workspaceJournalFiles(profileDir);
  assert.ok(markerPath);
  await client.close();
  process.kill(host1.pid, 'SIGKILL');
  assert.equal(await awaitCondition(() => {
    try {
      process.kill(host1.pid, 0);
      return false;
    } catch {
      return true;
    }
  }), true);
  await registrarSupervisor.dispose();
  process.kill(survivor.pid, 0);
  const markerBytes = fs.readFileSync(markerPath);
  assert.equal((JSON.parse(markerBytes.toString('utf8')) as { phase: string }).phase, 'pending');

  async function coldStart(machine: { machineId: string; bootId: string; bootStartedAtMs?: number }) {
    const retired: Array<{ receipt: string; exit: string }> = [];
    const recovered: Array<{ receipt: string; exit: string }> = [];
    const held: Array<{ receipt: string; exit: string }> = [];
    const supervisor = createHostMaintenanceSupervisor({
      profileDir,
      ownerId: LOCAL_OWNER,
      args: realMainArgs(),
      cwd: hostDir,
      env: buildIsolatedHostEnv(profileDir),
      machine,
      windowPublicKeySpki: spki,
      timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
      onEvent(event) {
        if (event.type === 'leftover-receipts-retired') retired.push(...(event.receipts as typeof retired));
        if (event.type === 'leftover-receipts-recovered') recovered.push(...(event.receipts as typeof recovered));
        if (event.type === 'leftover-receipts-held') held.push(...(event.receipts as typeof held));
      },
    });
    t.after(() => supervisor.dispose());
    const host = await step('cold start of the Host', () => supervisor.startInitialHost());
    const status = await step('cold-started Host reports a state', (signal) => waitForRuntimeState(profileDir, host.instanceId, ['ready', 'error'], undefined, signal));
    return { supervisor, status, retired, recovered, held };
  }

  const sameBoot = await coldStart(firstBoot);
  assert.equal(sameBoot.status.runtime?.state, 'ready', JSON.stringify(sameBoot.status.runtime));
  assert.deepEqual([sameBoot.retired, sameBoot.recovered], [[], []]);
  assert.deepEqual(sameBoot.held.map(entry => entry.exit), ['pending']);
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.equal(fs.existsSync(expectedTarget), false);
  const nonce = randomUUID();
  publishProbeChallenge(challengePath, nonce);
  const lateWrite = path.join(sourceWorkspace, 'late-write.json');
  assert.equal(await awaitFilePresent(lateWrite, 10_000), true);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);
  const restarted = await sameBoot.supervisor.restartCurrentHost();
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  if (!restarted.ok) return;
  const restartedStatus = await waitForRuntimeState(profileDir, restarted.instanceId, ['ready', 'error']);
  assert.equal(restartedStatus.runtime?.state, 'ready', JSON.stringify(restartedStatus.runtime));
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.equal(fs.existsSync(expectedTarget), false);
  await sameBoot.supervisor.dispose();

  fs.rmSync(observationPath, { force: true });
  assert.equal(await awaitFilePresent(donePath, 10_000), true);
  const rebooted = { ...firstBoot, bootId: 'os-boot:second', bootStartedAtMs: Date.now() };
  const afterReboot = await coldStart(rebooted);
  assert.equal(afterReboot.status.runtime?.state, 'ready', JSON.stringify(afterReboot.status.runtime));
  assert.deepEqual(afterReboot.recovered.map(entry => entry.exit), ['full-boot']);
  assert.deepEqual([afterReboot.retired, afterReboot.held], [[], []]);
  assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'completed');
  assert.equal(fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
  assert.equal((JSON.parse(fs.readFileSync(path.join(expectedTarget, 'late-write.json'), 'utf8')) as { nonce: string }).nonce, nonce);
  assert.equal(fs.lstatSync(sourceWorkspace).isSymbolicLink(), true);
  const settled = fs.readFileSync(markerPath);
  await afterReboot.supervisor.dispose();

  const again = await coldStart(rebooted);
  assert.equal(again.status.runtime?.state, 'ready', JSON.stringify(again.status.runtime));
  assert.deepEqual(again.retired.map(entry => entry.exit), ['observed']);
  assert.deepEqual([again.recovered, again.held], [[], []]);
  assert.deepEqual(fs.readFileSync(markerPath), settled);
  await again.supervisor.dispose();
});

test('a supervised cold start beside an orphaned Host that still holds the profile lease neither retires its pending record nor becomes a second writer', { skip: needsObserver, timeout: 300_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-orphan-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const step = watchRealHost(t, profileDir, 'real Host');
  const targetParent = path.join(root, 'ws-dest-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

  const orphanSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowPublicKeySpki: spki,
    timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
  });
  t.after(() => orphanSupervisor.dispose());
  const orphan = await step('start the orphaned Host', () => orphanSupervisor.startInitialHost());
  await step('orphaned Host ready', (signal) => waitForRuntimeState(profileDir, orphan.instanceId, ['ready'], undefined, signal), { watchRunning: true });
  const botId = 'bot-orphan-lease';
  const sourceWorkspace = seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);
  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: orphan.baseUrl,
    instanceId: orphan.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });
  const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  const expectedTarget = picked.body.result!.preview!.target;
  const scheduled = await client.invoke(CH_WS_SCHEDULE, [
    { botId, grantId: picked.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  await client.close();
  const observer = orphanSupervisor.currentHost()!.observerId;
  const leftover = await orphanSupervisor.store.listObserverReceipts(observer);
  assert.equal(leftover.length, 1);
  const [markerPath] = workspaceJournalFiles(profileDir);
  assert.ok(markerPath);
  const markerBytes = fs.readFileSync(markerPath);
  const ledgerPath = path.join(orphanSupervisor.evidenceDir, 'maintenance-generations.json');
  const ledgerBytes = fs.readFileSync(ledgerPath);

  const retired: unknown[] = [];
  const coldSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowPublicKeySpki: spki,
    timeoutMs: 60_000,
    onEvent(event) {
      if (event.type === 'leftover-receipts-retired') retired.push(event);
    },
  });
  t.after(() => coldSupervisor.dispose());
  const attempt = await coldSupervisor.startInitialHost().then(
    host => ({ ok: true as const, host }),
    (error: unknown) => ({ ok: false as const, error: String(error) }),
  );
  t.diagnostic(`cold start beside orphan: ${JSON.stringify(attempt)}`);
  assert.equal(attempt.ok, false, JSON.stringify(attempt));
  assert.deepEqual(retired, []);
  assert.equal(readHostEndpoint(profileDir)?.instanceId, orphan.instanceId);
  assert.equal(coldSupervisor.currentHost(), null);
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.deepEqual(fs.readFileSync(ledgerPath), ledgerBytes);
  assert.equal(fs.existsSync(expectedTarget), false);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);
  assert.equal((JSON.parse(markerBytes.toString('utf8')) as { phase: string }).phase, 'pending');
  await coldSupervisor.dispose();
  assert.equal(readHostEndpoint(profileDir)?.instanceId, orphan.instanceId);
});

test('cancelling and rescheduling a held cold-start move keeps holding the replacement move until a reboot proves the crashed tree exited, then retires the archived receipt and runs the replacement', { skip: needsObserver, timeout: 420_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-resched-hold-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const firstParent = path.join(root, 'ws-first-parent');
  const secondParent = path.join(root, 'ws-second-parent');
  for (const dir of [profileDir, firstParent, secondParent]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const botId = 'bot-hold-reschedule';
  const sourceWorkspace = path.join(ownerScopedPath(profileDir, LOCAL_OWNER), 'bots', botId, 'workspace');
  const observationPath = path.join(root, 'survivor.json');
  const challengePath = path.join(root, 'survivor-challenge');
  const donePath = path.join(root, 'survivor-done');
  const probe = writeEarlyDescendantProbe({
    root,
    observationPath,
    challengePath,
    answerPath: path.join(sourceWorkspace, 'late-after-reschedule.json'),
    donePath,
    lifetimeMs: 420_000,
  });
  t.after(async () => {
    fs.rmSync(observationPath, { force: true });
    await awaitFilePresent(donePath, 5_000);
  });
  const firstBoot = { machineId: 'resched-hold-machine', bootId: 'os-boot:first' };

  const registrarSupervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probe), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    machine: firstBoot,
    windowPublicKeySpki: spki,
    timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
    maintenanceExitTimeoutMs: 3_000,
  });
  t.after(() => registrarSupervisor.dispose());
  const host1 = await registrarSupervisor.startInitialHost();
  await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
  assert.equal(seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId), sourceWorkspace);
  assert.equal(await awaitFilePresent(observationPath, 10_000), true);
  const client1 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [firstParent] }),
  });
  const picked1 = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked1.status, 200, JSON.stringify(picked1.body));
  const firstTarget = picked1.body.result!.preview!.target;
  const scheduled1 = await client1.invoke(CH_WS_SCHEDULE, [
    { botId, grantId: picked1.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled1.status, 200, JSON.stringify(scheduled1.body));
  await client1.close();
  process.kill(host1.pid, 'SIGKILL');
  assert.equal(await awaitCondition(() => {
    try {
      process.kill(host1.pid, 0);
      return false;
    } catch {
      return true;
    }
  }), true);
  await registrarSupervisor.dispose();

  async function coldStart(machine: { machineId: string; bootId: string; bootStartedAtMs?: number }) {
    const retired: Array<{ receipt: string; exit: string }> = [];
    const recovered: Array<{ receipt: string; exit: string }> = [];
    const held: Array<{ receipt: string; exit: string }> = [];
    const supervisor = createHostMaintenanceSupervisor({
      profileDir,
      ownerId: LOCAL_OWNER,
      args: realMainArgs(),
      cwd: hostDir,
      env: buildIsolatedHostEnv(profileDir),
      machine,
      windowPublicKeySpki: spki,
      timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
      onEvent(event) {
        if (event.type === 'leftover-receipts-retired') retired.push(...(event.receipts as typeof retired));
        if (event.type === 'leftover-receipts-recovered') recovered.push(...(event.receipts as typeof recovered));
        if (event.type === 'leftover-receipts-held') held.push(...(event.receipts as typeof held));
      },
    });
    t.after(() => supervisor.dispose());
    const host = await supervisor.startInitialHost();
    const status = await waitForRuntimeState(profileDir, host.instanceId, ['ready', 'error']);
    return { supervisor, host, status, retired, recovered, held };
  }

  const sameBoot = await coldStart(firstBoot);
  assert.equal(sameBoot.status.runtime?.state, 'ready', JSON.stringify(sameBoot.status.runtime));
  assert.deepEqual(sameBoot.held.map(entry => entry.exit), ['pending']);

  const client2 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: sameBoot.host.baseUrl,
    instanceId: sameBoot.host.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 },
    pickDialog: async () => ({ canceled: false, filePaths: [secondParent] }),
  });
  const cancelled = await client2.invoke<{ phase: string }>(CH_WS_CANCEL, [botId]);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.result?.phase, 'cancelled');

  const picked2 = await client2.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked2.status, 200, JSON.stringify(picked2.body));
  const secondTarget = picked2.body.result!.preview!.target;
  assert.notEqual(secondTarget, firstTarget);
  const scheduled2 = await client2.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
    { botId, grantId: picked2.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled2.status, 200, JSON.stringify(scheduled2.body));
  const restartedCall = await client2.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(restartedCall.body.result?.relaunching, true, JSON.stringify(restartedCall.body));
  await client2.close();

  const restarted = await sameBoot.supervisor.waitForRestart();
  assert.ok(restarted?.ok, JSON.stringify(restarted));
  if (!restarted?.ok) return;
  const host3Status = await waitForRuntimeState(profileDir, restarted.instanceId, ['ready', 'error']);
  assert.equal(host3Status.runtime?.state, 'ready', JSON.stringify(host3Status.runtime));
  assert.equal(fs.existsSync(firstTarget), false);
  assert.equal(fs.existsSync(secondTarget), false);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);

  const thirdParent = path.join(root, 'third-target-parent');
  fs.mkdirSync(thirdParent, { recursive: true });
  const client3 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: restarted.baseUrl,
    instanceId: restarted.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 },
    pickDialog: async () => ({ canceled: false, filePaths: [thirdParent] }),
  });
  const status3 = await client3.invoke<{ phase: string; startupWarning?: string }>(CH_WS_STATUS, [botId]);
  assert.equal(status3.status, 200, JSON.stringify(status3.body));
  assert.equal(status3.body.result?.phase, 'pending');
  assert.equal(status3.body.result?.startupWarning, 'MIGRATION_WAITING_FOR_EXCLUSIVE_STARTUP');

  const cancelled2 = await client3.invoke<{ phase: string }>(CH_WS_CANCEL, [botId]);
  assert.equal(cancelled2.status, 200, JSON.stringify(cancelled2.body));
  assert.equal(cancelled2.body.result?.phase, 'cancelled');

  const picked3 = await client3.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked3.status, 200, JSON.stringify(picked3.body));
  const thirdTarget = picked3.body.result!.preview!.target;
  assert.notEqual(thirdTarget, secondTarget);
  const scheduled3 = await client3.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
    { botId, grantId: picked3.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(scheduled3.status, 200, JSON.stringify(scheduled3.body));
  const restartedCall2 = await client3.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(restartedCall2.body.result?.relaunching, true, JSON.stringify(restartedCall2.body));
  await client3.close();

  const restarted2 = await sameBoot.supervisor.waitForRestart();
  assert.ok(restarted2?.ok, JSON.stringify(restarted2));
  if (!restarted2?.ok) return;
  const host4Status = await waitForRuntimeState(profileDir, restarted2.instanceId, ['ready', 'error']);
  assert.equal(host4Status.runtime?.state, 'ready', JSON.stringify(host4Status.runtime));
  assert.equal(fs.existsSync(thirdTarget), false);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);

  const nonce = randomUUID();
  publishProbeChallenge(challengePath, nonce);
  assert.equal(await awaitFilePresent(path.join(sourceWorkspace, 'late-after-reschedule.json'), 10_000), true);
  await sameBoot.supervisor.dispose();

  fs.rmSync(observationPath, { force: true });
  assert.equal(await awaitFilePresent(donePath, 10_000), true);
  const rebooted = { ...firstBoot, bootId: 'os-boot:second', bootStartedAtMs: Date.now() };
  const afterReboot = await coldStart(rebooted);
  assert.equal(afterReboot.status.runtime?.state, 'ready', JSON.stringify(afterReboot.status.runtime));
  assert.deepEqual(afterReboot.retired.map(entry => entry.exit), ['observed']);
  assert.deepEqual(afterReboot.recovered.map(entry => entry.exit), ['observed']);
  assert.deepEqual(afterReboot.held.map(entry => entry.exit), ['full-boot']);
  assert.equal(fs.existsSync(firstTarget), false);
  assert.equal(fs.existsSync(secondTarget), false);
  assert.equal(fs.readFileSync(path.join(thirdTarget, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
  assert.equal(
    (JSON.parse(fs.readFileSync(path.join(thirdTarget, 'late-after-reschedule.json'), 'utf8')) as { nonce: string }).nonce,
    nonce,
  );
  assert.equal(fs.lstatSync(sourceWorkspace).isSymbolicLink(), true);
  await afterReboot.supervisor.dispose();

  const cleanStart = await coldStart(rebooted);
  assert.equal(cleanStart.status.runtime?.state, 'ready', JSON.stringify(cleanStart.status.runtime));
  assert.deepEqual(cleanStart.retired.map(entry => entry.exit).sort(), ['full-boot', 'observed']);
  assert.deepEqual([cleanStart.recovered, cleanStart.held], [[], []]);
  await cleanStart.supervisor.dispose();
});
