import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  LOCAL_OWNER,
  needsObserver,
  hostDir,
  controlledDrainChild,
  CH_WS_CHOOSE,
  CH_WS_SCHEDULE,
  CH_WS_RESTART,
  assertSlowFsPositiveDelay,
  realMainArgs,
  controlledChildArgs,
  dedicatedHostProfile,
  buildIsolatedHostEnv,
  prepareLocalProfileSession,
  waitForRuntimeState,
  connectRealHostClient,
  seedLocalBuddyWorkspace,
  workspaceJournalFiles,
  awaitFilePresent,
  awaitCondition,
  publishProbeChallenge,
  writeEarlyDescendantProbe,
  scheduleWorkspaceRestartNow,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

test('continuous tree observation holds successor while early detached descendant is alive, seals after exit, and fails closed on timeout or observation gap', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-descendant-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileA = dedicatedHostProfile(root, 'profile-hold');
  const targetParentA = path.join(root, 'ws-dest-hold');
  fs.mkdirSync(profileA, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParentA, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileA);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

  const obsA = path.join(profileA, 'old-descendant-a.json');
  const challengeA = path.join(root, 'challenge-a');
  const answerA = path.join(root, 'answer-a');
  const doneA = path.join(root, 'done-a');
  const probeA = writeEarlyDescendantProbe({
    root,
    observationPath: obsA,
    challengePath: challengeA,
    answerPath: answerA,
    donePath: doneA,
    lifetimeMs: 45_000,
  });
  t.after(async () => {
    fs.rmSync(obsA, { force: true });
    await awaitFilePresent(doneA, 5_000);
  });

  const supervisorA = createHostMaintenanceSupervisor({
    profileDir: profileA,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probeA), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileA),
    windowPublicKeySpki: spki,
    timeoutMs: 60_000,
  });
  t.after(() => supervisorA.dispose());

  const hostA1 = await supervisorA.startInitialHost();
  await waitForRuntimeState(profileA, hostA1.instanceId, ['ready']);
  seedLocalBuddyWorkspace(profileA, LOCAL_OWNER, 'bot-descendant-a');
  assert.equal(await awaitFilePresent(obsA, 10_000), true);
  const origA = JSON.parse(fs.readFileSync(obsA, 'utf8')) as { parent: number; pid: number };
  assert.equal(origA.parent, hostA1.pid);

  const clientA1 = await connectRealHostClient({
    t,
    profileDir: profileA,
    baseUrl: hostA1.baseUrl,
    instanceId: hostA1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParentA] }),
  });
  const targetA = await scheduleWorkspaceRestartNow(clientA1, 'bot-descendant-a');
  await clientA1.close();

  const rootExitedWhileDescendantAlive = await awaitCondition(() => {
    try {
      process.kill(hostA1.pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }, 15_000);
  assert.equal(rootExitedWhileDescendantAlive, true);
  assert.equal(supervisorA.isRestartInFlight(), true);
  assert.equal(supervisorA.lastRestartOutcome(), null);
  assert.equal(fs.existsSync(targetA), false);

  fs.rmSync(obsA, { force: true });
  assert.equal(await awaitFilePresent(doneA, 5_000), true);
  const restartA = await supervisorA.waitForRestart();
  assert.ok(restartA && restartA.ok === true, JSON.stringify(restartA));
  if (!restartA || !restartA.ok) return;
  assert.notEqual(restartA.pid, hostA1.pid);
  await waitForRuntimeState(profileA, restartA.instanceId, ['ready']);
  assert.equal(fs.readFileSync(path.join(targetA, 'notes.txt'), 'utf8'), 'real-host-workspace-data');

  const nonceA = randomUUID();
  publishProbeChallenge(challengeA, nonceA);
  const lateReplyA = (await awaitFilePresent(answerA, 500))
    ? (JSON.parse(fs.readFileSync(answerA, 'utf8')) as { pid?: number; nonce?: string })
    : null;
  const lateWriteA = lateReplyA?.nonce === nonceA && lateReplyA.pid === origA.pid;
  assert.equal(lateWriteA, false, 'Old descendant must not write after supervised successor starts');

  const profileB = dedicatedHostProfile(root, 'profile-timeout');
  const targetParentB = path.join(root, 'ws-dest-timeout');
  fs.mkdirSync(profileB, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParentB, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileB);
  const obsB = path.join(profileB, 'old-descendant-b.json');
  const challengeB = path.join(root, 'challenge-b');
  const answerB = path.join(root, 'answer-b');
  const doneB = path.join(root, 'done-b');
  const probeB = writeEarlyDescendantProbe({
    root,
    observationPath: obsB,
    challengePath: challengeB,
    answerPath: answerB,
    donePath: doneB,
    lifetimeMs: 45_000,
  });
  t.after(async () => {
    fs.rmSync(obsB, { force: true });
    await awaitFilePresent(doneB, 5_000);
  });

  const supervisorB = createHostMaintenanceSupervisor({
    profileDir: profileB,
    ownerId: LOCAL_OWNER,
    args: (generation) =>
      generation === 1
        ? [...controlledChildArgs().slice(0, -1), '--import', esmImportSpecifier(probeB), controlledDrainChild]
        : controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileB),
    windowPublicKeySpki: spki,
    timeoutMs: 60_000,
    exitTimeoutMs: 6_000,
  });
  t.after(() => supervisorB.dispose());

  const hostB1 = await supervisorB.startInitialHost();
  const observerB1 = supervisorB.currentHost()!.observerId;
  await waitForRuntimeState(profileB, hostB1.instanceId, ['ready']);
  seedLocalBuddyWorkspace(profileB, LOCAL_OWNER, 'bot-descendant-b');
  assert.equal(await awaitFilePresent(obsB, 10_000), true);
  const clientB1 = await connectRealHostClient({
    t,
    profileDir: profileB,
    baseUrl: hostB1.baseUrl,
    instanceId: hostB1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParentB] }),
  });
  const targetB = await scheduleWorkspaceRestartNow(clientB1, 'bot-descendant-b');
  await clientB1.close();

  const restartB = await supervisorB.waitForRestart();
  assert.ok(restartB && restartB.ok === false, JSON.stringify(restartB));
  if (!restartB || restartB.ok) return;
  assert.match(restartB.error, /Old process tree still active/);
  assert.equal(supervisorB.currentHost(), null);
  const unsealedB = await supervisorB.store.listObserverReceipts(observerB1);
  assert.equal(unsealedB.length, 1);
  assert.equal(fs.existsSync(targetB), false);
  fs.rmSync(obsB, { force: true });
  assert.equal(await awaitFilePresent(doneB, 5_000), true);

  const profileC = dedicatedHostProfile(root, 'profile-gap');
  const targetParentC = path.join(root, 'ws-dest-gap');
  fs.mkdirSync(profileC, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParentC, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileC);

  const unavailableSupervisor = createHostMaintenanceSupervisor({
    profileDir: profileC,
    ownerId: LOCAL_OWNER,
    args: controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileC),
    windowPublicKeySpki: spki,
    treeObserver: null,
  });
  t.after(() => unavailableSupervisor.dispose());
  await assert.rejects(() => unavailableSupervisor.startInitialHost(), /observer is unavailable/);

  const supervisorC = createHostMaintenanceSupervisor({
    profileDir: profileC,
    ownerId: LOCAL_OWNER,
    args: controlledChildArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileC),
    windowPublicKeySpki: spki,
    timeoutMs: 30_000,
  });
  t.after(() => supervisorC.dispose());

  const hostC1 = await supervisorC.startInitialHost();
  const currentC1 = supervisorC.currentHost()!;
  assert.ok(currentC1.helperPid && currentC1.helperPid > 0);
  await waitForRuntimeState(profileC, hostC1.instanceId, ['ready']);
  seedLocalBuddyWorkspace(profileC, LOCAL_OWNER, 'bot-gap');
  const clientC1 = await connectRealHostClient({
    t,
    profileDir: profileC,
    baseUrl: hostC1.baseUrl,
    instanceId: hostC1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParentC] }),
  });
  const pickedC = await clientC1.invoke<{ selected: boolean; preview?: { grantId: string } }>(
    CH_WS_CHOOSE,
    ['bot-gap', false],
  );
  const schedC = await clientC1.invoke(CH_WS_SCHEDULE, [
    { botId: 'bot-gap', grantId: pickedC.body.result!.preview!.grantId, restartNow: false },
  ]);
  assert.equal(schedC.status, 200);
  await clientC1.close();

  process.kill(currentC1.helperPid!, 'SIGKILL');
  const restartGap = await supervisorC.restartCurrentHost();
  assert.equal(restartGap.ok, false, JSON.stringify(restartGap));
  const retainedGap = await supervisorC.store.listObserverReceipts(currentC1.observerId);
  assert.equal(retainedGap.length, 1);
  assertSlowFsPositiveDelay(t, 'continuous-tree-observation');
});

test('unreadable workspace journal retains handover receipt, retries same handover after restore, and forgets terminal without re-execution', { skip: needsObserver, timeout: 300_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-ledger-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-dest-parent');
  const activityFile = path.join(root, 'maintenance-activity.json');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: (generation) => (generation === 1 ? controlledChildArgs() : realMainArgs()),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir, { CINDY_TEST_MAINT_ACTIVITY_FILE: activityFile }),
    windowPublicKeySpki: spki,
    timeoutMs: 120_000,
  });
  t.after(() => supervisor.dispose());

  const host1 = await supervisor.startInitialHost();
  await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
  const botId = 'bot-ledger-retain';
  seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);

  const client1 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });
  const picked = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200);
  const grantId = picked.body.result!.preview!.grantId;
  const expectedTarget = picked.body.result!.preview!.target;
  const scheduled = await client1.invoke<{ status: { phase: string }; relaunching: boolean }>(
    CH_WS_SCHEDULE,
    [{ botId, grantId, restartNow: false }],
  );
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.body.result?.status.phase, 'pending');

  const observer1 = supervisor.currentHost()!.observerId;
  for (const category of ['terminal', 'ghost', 'slot', 'remote'] as const) {
    for (const state of ['unknown', 'busy'] as const) {
      fs.writeFileSync(activityFile, JSON.stringify({ [category]: state }));
      const refused = await client1.invoke(CH_WS_RESTART, [botId]);
      const label = `${category}=${state}: ${JSON.stringify(refused.body)}`;
      assert.equal(refused.body.ok, false, label);
      assert.equal(refused.body.error?.code, 'PRECONDITION_FAILED', label);
      assert.match(refused.body.error?.message ?? '', /maintenance_scope_changed/, label);
      assert.equal(supervisor.isRestartInFlight(), false, label);
      assert.equal(supervisor.currentHost()?.instanceId, host1.instanceId, label);
      assert.equal((await supervisor.store.listObserverReceipts(observer1)).length, 1, label);
    }
  }
  fs.rmSync(activityFile);
  await client1.close();

  const before = await supervisor.store.listObserverReceipts(observer1);
  assert.equal(before.length, 1);
  const markerFiles = workspaceJournalFiles(profileDir);
  assert.equal(markerFiles.length, 1);
  const markerPath = markerFiles[0]!;
  const savedBytes = fs.readFileSync(markerPath);
  const savedMarker = JSON.parse(savedBytes.toString('utf8')) as { id: string; phase: string };
  assert.equal(savedMarker.id, before[0]!.receiptId);
  assert.equal(savedMarker.phase, 'pending');
  assert.equal(fs.existsSync(expectedTarget), false);

  let corruptResult;
  try {
    fs.writeFileSync(markerPath, '{');
    corruptResult = await supervisor.restartCurrentHost();
  } finally {
    fs.writeFileSync(markerPath, savedBytes);
  }
  assert.equal(corruptResult.ok, false, JSON.stringify(corruptResult));
  const afterCorrupt = await supervisor.store.listObserverReceipts(observer1);
  assert.equal(afterCorrupt.length, 1, 'Unreadable workspace journal must retain the handover receipt');
  assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'pending');

  const retried = await supervisor.restartCurrentHost();
  assert.equal(retried.ok, true, JSON.stringify(retried));
  if (!retried.ok) return;
  const ready2 = await waitForRuntimeState(profileDir, retried.instanceId, ['ready']);
  assert.equal(ready2.runtime?.state, 'ready');
  assert.equal(
    fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'),
    'real-host-workspace-data',
  );
  const observer2 = supervisor.currentHost()!.observerId;
  const postMoveMarker = path.join(expectedTarget, 'after-move-sentinel.txt');
  fs.writeFileSync(postMoveMarker, 'must-not-rerun', 'utf8');

  const third = await supervisor.restartCurrentHost();
  assert.equal(third.ok, true, JSON.stringify(third));
  if (!third.ok) return;
  const ready3 = await waitForRuntimeState(profileDir, third.instanceId, ['ready']);
  assert.equal(ready3.runtime?.state, 'ready');
  assert.equal((await supervisor.store.listObserverReceipts(observer2)).length, 0);
  assert.equal(fs.readFileSync(postMoveMarker, 'utf8'), 'must-not-rerun');
  assert.equal(
    fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'),
    'real-host-workspace-data',
  );
  assertSlowFsPositiveDelay(t, 'ledger-retain-and-retry');
});
