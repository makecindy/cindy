import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { configureAppDataDir, configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.ts';
import { createPersonalizationStore } from '../../desktop/src/main/host-settings/personalization-store.ts';
import { createDeviceLinkSettingsStore } from '../../desktop/src/main/device-link/settings-store.ts';
import { createDelegatedPersonalization } from '../../desktop/src/main/host-settings/personalization-host-client.ts';
import { deviceAccessProofPath, readDeviceAccessEpoch } from '../../desktop/src/main/device-link/deviceAccessFence.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostIpcRoute } from './ipc-route.mjs';
import { personalizationAssembly } from './assembly/personalization.ts';

test('delegated device save and another process revoking access share a commit fence', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-delegated-prompt-'));
  configureAppDataDir(root);
  configureUserDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId: 'delegated-owner' });
  const owner = getActiveDataOwnerPushStamp();
  const events = [];
  const admission = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0, assertWritable() {} };
  const bindings = personalizationAssembly.bind({ profileDir: root, localDbAdmission: admission, publish: e => events.push(e) });
  const settings = createDeviceLinkSettingsStore({ getUserDataDir: () => root,
    withAvailabilityPolicyMutation: async (_provider, work) => work(), preserveUnreadable: true });
  await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
  const epoch = readDeviceAccessEpoch(root);
  const nonce = 'a'.repeat(32);
  fs.writeFileSync(deviceAccessProofPath(root, nonce), 'b'.repeat(64));
  const migrated = await bindings['personalization:migrate']([owner, 'old'], { owner, signal: new AbortController().signal });
  const initial = await bindings['personalization:save']([owner, 'old', migrated.revision], { owner, signal: new AbortController().signal });
  events.length = 0;
  const route = createHostIpcRoute({ instanceId: 'instance', entries: HOST_IPC_FAMILIES.personalization,
    bindings, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable() {} });
  const entry = HOST_IPC_FAMILIES.personalization.find(item => item.channel === 'personalization:device-save');
  const invoke = args => route.handle({ channel: entry.channel, caller: 'local-api:test',
    headers: { 'x-cindy-host-instance': 'instance', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
    body: { args, owner } });
  const client = createDelegatedPersonalization({ invoke: async (requestEntry, args) => {
    const response = await route.handle({ channel: requestEntry.channel, caller: 'local-api:test',
      headers: { 'x-cindy-host-instance': 'instance', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(requestEntry) },
      body: { args, owner } });
    if (!response.body.ok) throw new Error(response.body.error.message);
    return response.body.result;
  } }, () => owner, () => false);
  const store = createPersonalizationStore(() => ownerScopedPath(root, owner.dataOwnerId, 'personalization.json'),
    () => `${owner.dataOwnerId}:${owner.ownerGeneration}`);
  let release = () => {};
  let entered;
  const locked = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const blocker = store.save('old', { expectedRevision: initial.revision, beforePublish: async () => { entered(); await resume; } });
  t.after(() => { release(); commitVolatileAppSession('signed-out', null, true); fs.rmSync(root, { recursive: true, force: true }); });
  await locked;
  const pending = client.save(owner, 'new', initial.revision, { controller: 'peer', epoch });
  const fence = path.join(root, 'device-control-access-epoch.lock');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(fence)) {
    if (Date.now() > deadline) throw new Error('device access fence was not acquired');
    // real-wait: Wait for the Host process to publish its cross-process lock.
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const moduleUrl = pathToFileURL(path.resolve('..', 'desktop', 'src', 'main', 'device-link', 'settings-store.ts')).href;
  const script = `import { createDeviceLinkSettingsStore } from ${JSON.stringify(moduleUrl)};
    const store = createDeviceLinkSettingsStore({getUserDataDir: () => process.env.TEST_PROFILE,
      withAvailabilityPolicyMutation: async (_provider, work) => work(), preserveUnreadable: true});
    process.stdout.write('ready\\n');
    await store.writeDeviceLinkSetting('remoteControlEnabled', false);`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', script],
    { env: { ...process.env, TEST_PROFILE: root }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  let exited = false;
  const childExit = new Promise(resolve => child.once('exit', code => { exited = true; resolve(code); }));
  // real-wait: Verify that the other process cannot complete its write while the lock is held.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(exited, false);
  release();
  await blocker;
  const saved = await pending;
  assert.equal(saved.userPrompt, 'new');
  assert.equal(await childExit, 0, stderr);
  assert.equal(store.inspect().value.userPrompt, 'new');
  assert.notEqual(readDeviceAccessEpoch(root), epoch);
  const stale = await invoke([owner, 'late', saved.revision, 'peer', epoch, nonce]);
  assert.equal(stale.body.ok, false);
  assert.equal(store.inspect().value.userPrompt, 'new');
  assert.equal(events.length, 1);
  await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
  const freshEpoch = readDeviceAccessEpoch(root);
  fs.writeFileSync(path.join(root, 'device-link-settings.json'), JSON.stringify({ remoteControlEnabled: true, revokedControllers: 'corrupt' }));
  const corrupt = await invoke([owner, 'late', saved.revision, 'peer', freshEpoch, nonce]);
  assert.equal(corrupt.body.ok, false);
  assert.equal(store.inspect().value.userPrompt, 'new');
  assert.equal(events.length, 1);
});
