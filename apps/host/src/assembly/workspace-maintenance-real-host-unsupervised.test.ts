import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bareAbsoluteImports, esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { requestWorkspaceMove } from '../../../desktop/src/main/workspace-migration/service.js';
import { readHostEndpoint, requestHostStop } from '../control.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  LOCAL_OWNER,
  slowFsLoader,
  maintenanceLoader,
  CH_WS_STATUS,
  CH_WS_CHOOSE,
  CH_WS_SCHEDULE,
  CH_WS_RESTART,
  assertSlowFsPositiveDelay,
  realMainArgs,
  controlledChildArgs,
  dedicatedHostProfile,
  prepareLocalProfileSession,
  waitForRuntimeState,
  connectRealHostClient,
  seedLocalBuddyWorkspace,
  workspaceJournalFiles,
  launchUnsupervisedRealHost,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

test('every loader a spawned Host is told to --import is a file URL or a relative or package specifier', () => {
  assert.deepEqual(bareAbsoluteImports(realMainArgs()), []);
  assert.deepEqual(bareAbsoluteImports(controlledChildArgs()), []);
  assert.match(esmImportSpecifier(maintenanceLoader), /^file:/);
  assert.match(esmImportSpecifier(slowFsLoader), /^file:/);
});

test('unsupervised real apps/host/src/main.ts serves pickers over WS, refuses schedule/restart fail-closed, blocks a cold-start marker while its registrar lives, and keeps holding it after the registrar exits because only a supervisor can prove the old tree is gone', { timeout: 240_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-unsupervised-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const targetParent = path.join(root, 'ws-target-parent');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const first = await launchUnsupervisedRealHost({ t, profileDir, windowSpki: spki });
  const ready = await waitForRuntimeState(profileDir, first.endpoint.instanceId, ['ready']);
  assert.equal(ready.runtime?.state, 'ready');
  assert.equal(ready.runtime?.owner, LOCAL_OWNER);

  const botId = 'bot-unsupervised';
  const sourceWorkspace = seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);

  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: first.endpoint.baseUrl,
    instanceId: first.endpoint.instanceId,
    privateKey,
    owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 },
    pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
  });

  const wsStatus = await client.invoke<{ phase: string; canSchedule: boolean }>(CH_WS_STATUS, [botId]);
  assert.equal(wsStatus.status, 200, JSON.stringify(wsStatus.body));
  assert.equal(wsStatus.body.result?.phase, 'none');
  assert.equal(wsStatus.body.result?.canSchedule, false);

  const pickedTarget = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
    CH_WS_CHOOSE,
    [botId, false],
  );
  assert.equal(pickedTarget.status, 200, JSON.stringify(pickedTarget.body));
  assert.equal(pickedTarget.body.ok, true, JSON.stringify(pickedTarget.body));
  assert.equal(pickedTarget.body.result?.selected, true, JSON.stringify(pickedTarget.body));
  assert.ok(pickedTarget.body.result?.preview?.grantId, JSON.stringify(pickedTarget.body));
  const plannedTarget = pickedTarget.body.result!.preview!.target;

  const wsScheduleRefused = await client.invoke(CH_WS_SCHEDULE, [
    { botId, grantId: pickedTarget.body.result!.preview!.grantId, restartNow: true },
  ]);
  assert.equal(wsScheduleRefused.body.ok, false, JSON.stringify(wsScheduleRefused.body));
  assert.equal(wsScheduleRefused.body.error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual(workspaceJournalFiles(profileDir), []);

  const wsRestart = await client.invoke<{ relaunching: boolean }>(CH_WS_RESTART, [botId]);
  assert.equal(wsRestart.status, 200, JSON.stringify(wsRestart.body));
  assert.equal(wsRestart.body.result?.relaunching, false, JSON.stringify(wsRestart.body));
  assert.equal(first.child.exitCode, null);
  assert.equal(readHostEndpoint(profileDir)?.instanceId, first.endpoint.instanceId);

  await client.close();
  await requestHostStop(profileDir);
  const [firstExit] = await first.exited;
  assert.equal(firstExit, 0);

  const ownerRoot = ownerScopedPath(profileDir, LOCAL_OWNER);
  await requestWorkspaceMove(ownerRoot, botId, plannedTarget, () => {}, undefined, async () => {});
  const [markerPath] = workspaceJournalFiles(profileDir);
  assert.ok(markerPath);
  const markerBytes = fs.readFileSync(markerPath);
  const marker = JSON.parse(markerBytes.toString('utf8')) as { phase: string; processToken: string };
  assert.equal(marker.phase, 'pending');
  assert.match(marker.processToken, /^maintenance-v1:/);

  const second = await launchUnsupervisedRealHost({ t, profileDir, windowSpki: spki });
  const errored = await waitForRuntimeState(profileDir, second.endpoint.instanceId, ['error']);
  assert.equal(errored.runtime?.state, 'error');
  assert.match(String(errored.runtime?.detail ?? ''), /MIGRATION_REQUIRES_MAINTENANCE_PROOF/);
  assert.deepEqual(fs.readFileSync(markerPath), markerBytes);
  assert.equal(fs.existsSync(plannedTarget), false);
  assert.equal(fs.readFileSync(path.join(sourceWorkspace, 'notes.txt'), 'utf8'), 'real-host-workspace-data');

  await requestHostStop(profileDir);
  await second.exited;

  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(gone, 'exit');
  fs.writeFileSync(markerPath, JSON.stringify({
    ...marker,
    pid: gone.pid,
    processToken: marker.processToken.replace(/:[^:]+$/, ':exited-registrar'),
  }));
  const exitedBytes = fs.readFileSync(markerPath);
  const third = await launchUnsupervisedRealHost({ t, profileDir, windowSpki: spki });
  const ready3 = await waitForRuntimeState(profileDir, third.endpoint.instanceId, ['ready', 'error']);
  assert.equal(ready3.runtime?.state, 'ready', JSON.stringify(ready3.runtime));
  assert.deepEqual(fs.readFileSync(markerPath), exitedBytes);
  assert.equal(fs.existsSync(plannedTarget), false);
  assert.equal(fs.lstatSync(sourceWorkspace).isDirectory(), true);
  assert.equal(fs.readFileSync(path.join(sourceWorkspace, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
  await requestHostStop(profileDir);
  await third.exited;
  assertSlowFsPositiveDelay(t, 'unsupervised-real-host');
});
