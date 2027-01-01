import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { configureAppDataDir, configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, onAppSessionPreInvalidation } from '../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.ts';
import { createPersonalizationStore } from '../../desktop/src/main/host-settings/personalization-store.ts';
import { createDeviceLinkSettingsStore } from '../../desktop/src/main/device-link/settings-store.ts';
import { createDelegatedPersonalization, revokeWebPersonalizationGrants } from '../../desktop/src/main/host-settings/personalization-host-client.ts';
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

test('delegated web save commits to Host and session invalidation cancels a save waiting for the store', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-delegated-web-prompt-'));
  configureAppDataDir(root);
  configureUserDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId: 'web-owner' });
  const owner = getActiveDataOwnerPushStamp();
  const events = [];
  const readHostOwner = () => owner;
  const admission = { readOwnerStamp: readHostOwner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0, assertWritable() {} };
  const bindings = personalizationAssembly.bind({ profileDir: root, localDbAdmission: admission, publish: e => events.push(e) });
  const route = createHostIpcRoute({ instanceId: 'instance', entries: HOST_IPC_FAMILIES.personalization,
    bindings, readOwnerStamp: readHostOwner, assertWritable() {} });
  const webReceipts = [];
  const client = createDelegatedPersonalization({ invoke: async (entry, args) => {
    const response = await route.handle({ channel: entry.channel, caller: 'local-api:test',
      headers: { 'x-cindy-host-instance': 'instance', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
      body: { args, owner } });
    if (entry.channel === 'personalization:web-save') webReceipts.push(response.body);
    if (!response.body.ok) throw new Error(response.body.error.message);
    return response.body.result;
  } }, getActiveDataOwnerPushStamp, () => false);
  const store = createPersonalizationStore(() => ownerScopedPath(root, owner.dataOwnerId, 'personalization.json'),
    () => `${owner.dataOwnerId}:${owner.ownerGeneration}`);
  let release = () => {};
  t.after(() => { release(); commitVolatileAppSession('signed-out', null, true); fs.rmSync(root, { recursive: true, force: true }); });
  const removeRevocationHook = onAppSessionPreInvalidation(revokeWebPersonalizationGrants);
  t.after(removeRevocationHook);
  const initial = await client.inspect(owner);
  assert.equal(initial.initialized, false);
  assert.equal(fs.existsSync(ownerScopedPath(root, owner.dataOwnerId, 'personalization.json')), false);
  events.length = 0;
  const authority = () => ({ expiresAtMs: Date.now() + 30_000, assertCurrent() {
    assert.deepEqual(getActiveDataOwnerPushStamp(), owner);
  } });
  const saved = await client.save(owner, 'saved by web', initial.revision, authority());
  assert.equal(saved.userPrompt, 'saved by web');
  assert.equal((await client.migrate(owner, 'old')).userPrompt, 'saved by web');
  assert.equal(store.inspect().value.userPrompt, 'saved by web');
  assert.equal(webReceipts[0].ok, true);
  assert.equal(events.length, 1);
  let entered;
  const locked = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const blocker = store.save(saved.userPrompt, { expectedRevision: saved.revision, beforePublish: async () => { entered(); await resume; } });
  await locked;
  const pending = assert.rejects(client.save(owner, 'must not persist', saved.revision, authority()));
  const fence = path.join(root, 'device-control-access-epoch.lock');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(fence)) {
    if (Date.now() > deadline) throw new Error('web access fence was not acquired');
    // real-wait: Wait until Host admits the save while the settings store remains locked.
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  commitVolatileAppSession('signed-out', null, true);
  release();
  await blocker;
  await pending;
  assert.equal(webReceipts.length, 2);
  assert.equal(webReceipts[1].ok, false);
  assert.equal(store.inspect().value.userPrompt, 'saved by web');
  assert.equal(events.length, 1);
});

test('Host rejects a waiting web save when the grant holder process exits unexpectedly', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-delegated-web-crash-'));
  configureAppDataDir(root);
  configureUserDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId: 'web-crash-owner' });
  const owner = getActiveDataOwnerPushStamp();
  const events = [];
  const readHostOwner = () => owner;
  const admission = { readOwnerStamp: readHostOwner, isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 0, assertWritable() {} };
  const bindings = personalizationAssembly.bind({ profileDir: root, localDbAdmission: admission, publish: e => events.push(e) });
  const route = createHostIpcRoute({ instanceId: 'instance', entries: HOST_IPC_FAMILIES.personalization,
    bindings, readOwnerStamp: readHostOwner, assertWritable() {} });
  const invoke = (channel, args) => {
    const entry = HOST_IPC_FAMILIES.personalization.find(item => item.channel === channel);
    return route.handle({ channel, caller: 'local-api:test',
      headers: { 'x-cindy-host-instance': 'instance', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
      body: { args, owner } });
  };
  let release = () => {};
  let child;
  let childExit;
  t.after(async () => {
    if (child) { child.kill(); await childExit; }
    release();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const initial = await invoke('personalization:migrate', [owner, 'before']);
  assert.equal(initial.body.ok, true);
  const current = await invoke('personalization:save', [owner, 'before', initial.body.result.revision]);
  assert.equal(current.body.ok, true);
  events.length = 0;
  const store = createPersonalizationStore(() => ownerScopedPath(root, owner.dataOwnerId, 'personalization.json'),
    () => `${owner.dataOwnerId}:${owner.ownerGeneration}`);
  const nonce = 'c'.repeat(32);
  const proofPath = deviceAccessProofPath(root, nonce);
  fs.writeFileSync(proofPath, 'd'.repeat(64), { mode: 0o600 });
  const moduleUrl = pathToFileURL(path.resolve('..', 'desktop', 'src', 'main', 'host-settings', 'web-personalization-fence.ts')).href;
  const script = `import { createWebGrantLiveness } from ${JSON.stringify(moduleUrl)};
    const close = createWebGrantLiveness(process.env.TEST_PROFILE, process.env.TEST_NONCE);
    process.stdout.write('ready\\n');
    process.stdin.once('end', close);
    process.stdin.resume();`;
  child = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', script],
    { env: { ...process.env, TEST_PROFILE: root, TEST_NONCE: nonce }, stdio: ['pipe', 'pipe', 'pipe'] });
  childExit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  await Promise.race([
    new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); }),
    childExit.then(() => { throw new Error('web grant holder exited before acquiring its lock'); }),
  ]);
  assert.equal(fs.existsSync(`${proofPath}.sqlite`), true);
  let entered;
  const locked = new Promise(resolve => { entered = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const blocker = store.save('before', { expectedRevision: current.body.result.revision, beforePublish: async () => { entered(); await resume; } });
  await locked;
  const pending = invoke('personalization:web-save', [owner, 'after', current.body.result.revision, Date.now() + 30_000, nonce]);
  const fence = path.join(root, 'device-control-access-epoch.lock');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(fence)) {
    if (Date.now() > deadline) throw new Error('web access fence was not acquired');
    // real-wait: Wait for the Host to acquire the access fence before terminating the grant holder.
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(child.kill('SIGKILL'), true);
  assert.notEqual((await childExit).code, 0);
  assert.equal(fs.existsSync(proofPath), true);
  assert.equal(fs.existsSync(`${proofPath}.sqlite`), true);
  release();
  await blocker;
  const rejected = await pending;
  assert.equal(rejected.body.ok, false);
  assert.equal(store.inspect().value.userPrompt, 'before');
  assert.equal(events.length, 0);
});
