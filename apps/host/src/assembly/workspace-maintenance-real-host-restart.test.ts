import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  LOCAL_OWNER,
  needsObserver,
  hostDir,
  CH_WS_CHOOSE,
  CH_WS_SCHEDULE,
  CH_WS_RESTART,
  CH_WS_STATUS,
  CH_WS_CANCEL,
  assertSlowFsPositiveDelay,
  watchRealHost,
  REAL_HOST_STEP_TIMEOUT_MS,
  REAL_HOST_TEST_TIMEOUT_MS,
  realMainArgs,
  dedicatedHostProfile,
  buildIsolatedHostEnv,
  prepareLocalProfileSession,
  waitForRuntimeState,
  attemptUnkeyedWindowOpen,
  createTestWindowKeyRelay,
  connectRealHostClient,
  seedLocalBuddyWorkspace,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

test('supervised real apps/host/src/main.ts migrates workspace across real successor restart via live #17391 probes', { skip: needsObserver, timeout: REAL_HOST_TEST_TIMEOUT_MS }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-ws-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-dest-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const step = watchRealHost(t, profileDir, 'real Host');

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const owner = { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 };
  const relay = createTestWindowKeyRelay(spki);
  let probeSuccessorWindow = false;
  let successorWindowProbe:
    | { instanceId: string; runtimeState?: string; challenge: string | null; openStatus: number }
    | { instanceId: string; error: string }
    | null = null;
  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowKeyRelay: relay,
    timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
    verifyLiveEndpoint: async (endpoint) => {
      if (!probeSuccessorWindow) return true;
      probeSuccessorWindow = false;
      try {
        const ready = await waitForRuntimeState(profileDir, endpoint.instanceId, ['ready']);
        const attempt = await attemptUnkeyedWindowOpen({
          profileDir,
          baseUrl: endpoint.baseUrl,
          instanceId: endpoint.instanceId,
          privateKey,
          owner,
        });
        successorWindowProbe = { instanceId: endpoint.instanceId, runtimeState: ready.runtime?.state, ...attempt };
      } catch (error) {
        successorWindowProbe = { instanceId: endpoint.instanceId, error: String(error) };
      }
      return true;
    },
  });
  t.after(() => supervisor.dispose());

  const host1 = await step('start the first Host', () => supervisor.startInitialHost());
  const ready1 = await step('first Host ready', (signal) => waitForRuntimeState(profileDir, host1.instanceId, ['ready'], undefined, signal), { watchRunning: true });
  assert.equal(ready1.runtime?.state, 'ready');
  assert.equal(relay.boundInstance(), host1.instanceId);

  const botId = 'bot-supervised-move';
  seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);

  const client1 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host1.baseUrl,
    instanceId: host1.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });

  const picked = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(picked.status, 200);
  assert.equal(picked.body.result?.selected, true);
  const grantId = picked.body.result!.preview!.grantId;
  const expectedTarget = picked.body.result!.preview!.target;

  const scheduled = await client1.invoke<{ status: { phase: string }; relaunching: boolean }>(
    CH_WS_SCHEDULE,
    [{ botId, grantId, restartNow: false }],
  );
  assert.equal(scheduled.status, 200);
  assert.equal(scheduled.body.ok, true);
  assert.equal(scheduled.body.result?.status.phase, 'pending');
  assert.equal(scheduled.body.result?.relaunching, false);

  probeSuccessorWindow = true;
  const restartAccepted = await client1.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(restartAccepted.status, 200, JSON.stringify(restartAccepted));
  assert.equal(restartAccepted.body.ok, true);
  assert.equal(restartAccepted.body.result?.relaunching, true);

  await client1.close();
  const restarted = await step('successor Host restart', () => supervisor.waitForRestart());
  assert.ok(restarted && restarted.ok, JSON.stringify(restarted));
  if (!restarted || !restarted.ok) return;
  assert.notEqual(restarted.instanceId, host1.instanceId);
  assert.notEqual(restarted.pid, host1.pid);

  assert.deepEqual(successorWindowProbe, {
    instanceId: restarted.instanceId,
    runtimeState: 'ready',
    challenge: null,
    openStatus: 403,
  });
  assert.equal(relay.boundInstance(), restarted.instanceId);

  const ready2 = await step('successor Host ready', (signal) => waitForRuntimeState(profileDir, restarted.instanceId, ['ready'], undefined, signal), { watchRunning: true });
  assert.equal(ready2.runtime?.state, 'ready');
  assert.equal(
    fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'),
    'real-host-workspace-data',
  );

  const client2 = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: restarted.baseUrl,
    instanceId: restarted.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
  });
  t.diagnostic(`successor window challenge after ${client2.challengeAttempts} connection attempt(s)`);
  const wsStatus = await client2.invoke<{ phase: string; currentTarget?: string; canSchedule: boolean }>(CH_WS_STATUS, [botId]);
  assert.equal(wsStatus.status, 200);
  assert.equal(wsStatus.body.result?.phase, 'completed');
  assert.equal(wsStatus.body.result?.currentTarget, expectedTarget);
  assert.equal(wsStatus.body.result?.canSchedule, true);
  await client2.close();
  assertSlowFsPositiveDelay(t, 'supervised-real-host-workspace');
});

test('supervised real apps/host/src/main.ts restarts a same-buddy cancel-then-reschedule with the new receipt only and consumes it exactly once', { skip: needsObserver, timeout: REAL_HOST_TEST_TIMEOUT_MS }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-resched-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  const firstParent = path.join(root, 'ws-first-parent');
  const secondParent = path.join(root, 'ws-second-parent');
  for (const dir of [profileDir, firstParent, secondParent]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const step = watchRealHost(t, profileDir, 'real Host');

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const owner = { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 };
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env: buildIsolatedHostEnv(profileDir),
    windowKeyRelay: createTestWindowKeyRelay(spki),
    timeoutMs: REAL_HOST_STEP_TIMEOUT_MS,
    onEvent: event => { events.push(event); },
  });
  t.after(() => supervisor.dispose());

  const host1 = await step('start the first Host', () => supervisor.startInitialHost());
  assert.equal((await step('first Host ready', (signal) => waitForRuntimeState(profileDir, host1.instanceId, ['ready'], undefined, signal), { watchRunning: true })).runtime?.state, 'ready');
  const botId = 'bot-supervised-resched';
  seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);
  let pickedParent = firstParent;
  const client1 = await connectRealHostClient({
    t, profileDir, baseUrl: host1.baseUrl, instanceId: host1.instanceId, privateKey, owner,
    pickDialog: async () => ({ canceled: false, filePaths: [pickedParent] }),
  });
  const scheduleTo = async () => {
    const picked = await client1.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(CH_WS_CHOOSE, [botId, false]);
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
    const scheduled = await client1.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
      { botId, grantId: picked.body.result!.preview!.grantId, restartNow: false },
    ]);
    assert.equal(scheduled.body.result?.status.phase, 'pending', JSON.stringify(scheduled.body));
    return picked.body.result!.preview!.target;
  };

  const initialStatus = await client1.invoke<{ phase: string; canSchedule: boolean }>(CH_WS_STATUS, [botId]);
  assert.equal(initialStatus.status, 200, JSON.stringify(initialStatus.body));
  assert.equal(initialStatus.body.result?.canSchedule, true);
  const replacedTarget = await scheduleTo();
  const cancelled = await client1.invoke<{ phase: string; canSchedule: boolean }>(CH_WS_CANCEL, [botId]);
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.result?.canSchedule, true);
  pickedParent = secondParent;
  const currentTarget = await scheduleTo();
  assert.notEqual(currentTarget, replacedTarget);
  const registered = events.filter(event => event.type === 'receipt-registered').map(event => String(event.receiptId));
  assert.equal(new Set(registered).size, 2);

  const accepted = await client1.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(accepted.body.result?.relaunching, true, JSON.stringify(accepted.body));
  await client1.close();
  const restarted = await step('successor Host restart', () => supervisor.waitForRestart());
  assert.ok(restarted?.ok, JSON.stringify(restarted));
  if (!restarted?.ok) return;
  assert.equal((await step('successor Host ready', (signal) => waitForRuntimeState(profileDir, restarted.instanceId, ['ready'], undefined, signal), { watchRunning: true })).runtime?.state, 'ready');

  const client2 = await connectRealHostClient({
    t, profileDir, baseUrl: restarted.baseUrl, instanceId: restarted.instanceId, privateKey, owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
  });
  const status = await client2.invoke<{ phase: string; currentTarget?: string }>(CH_WS_STATUS, [botId]);
  const again = await client2.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  await client2.close();
  const prepared = events.filter(event => event.type === 'restart-prepared').map(event => String(event.receiptId));
  assert.deepEqual(
    {
      successor: restarted.instanceId !== host1.instanceId,
      phase: status.body.result?.phase,
      currentTarget: status.body.result?.currentTarget,
      moved: fs.readFileSync(path.join(currentTarget, 'notes.txt'), 'utf8'),
      replacedTargetUsed: fs.existsSync(replacedTarget),
      prepared,
      secondRestartRelaunched: again.body.result?.relaunching === true,
      inFlight: supervisor.isRestartInFlight(),
      active: supervisor.currentHost()?.instanceId,
    },
    {
      successor: true,
      phase: 'completed',
      currentTarget,
      moved: 'real-host-workspace-data',
      replacedTargetUsed: false,
      prepared: [registered[1]],
      secondRestartRelaunched: false,
      inFlight: false,
      active: restarted.instanceId,
    },
  );
  assertSlowFsPositiveDelay(t, 'supervised-real-host-reschedule');
});
