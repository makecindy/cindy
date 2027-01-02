import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createProfileHoldNotifier } from '../../agent/profile-hold.js';
import { PROVIDER_GROUP_COMMAND_IPC } from '../../ipc-bindings/provider-group.js';
import { quietFastPolicies } from '../../test-support/quiet-fast-policies.js';
import { createHostProviderGroupCutover, type HostProviderGroupCutoverDeps } from './provider-group-cutover.js';
import type { HostProviderGroupRecoverySources } from './provider-group-recovery.js';
import { createHostProviderGroupExecutionAdmission, type HostProviderGroupHostServices } from './provider-group-host.js';

const ownerlessServices = (profileDir: string) => ({
  profileDir, serverApi: {}, agentGraph: null, providerConfig: null, ownerConfirmations: null, currentDeviceId: 'here',
  sessionControlAdmission: { current: () => null },
  taskWriteAdmission: { readOwnerStamp: () => ({ dataOwnerId: null, ownerGeneration: 0 }), isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {} },
  profileHolds: createProfileHoldNotifier(), hostLog: { warn() {}, info() {}, error() {} },
  inputQueue: { isHeldForDesktop: () => false, isTurnRunning: () => false, isTurnRecovering: () => false, orcaCoordinator: () => null },
  eventHub: { publish() {}, subscribe: () => () => {} },
  account: { authenticated: false, realm: null }, captureOwnerCredentials: () => null, listProviders: async () => ({ providers: [] }),
  currentGateway: () => null, runtime: { owner: null }, layout: { version: '1' },
}) as unknown as HostProviderGroupHostServices;
const ownerlessDeps = (): HostProviderGroupCutoverDeps => ({
  deviceLink: () => null, codexRuntime: () => null, fastPolicies: () => quietFastPolicies, remoteProviderAccess: () => null, remoteModelAccess: () => null,
  hostUsageService: () => null, runtimeSelection: () => null, withAvailabilityPolicyMutation: async (_providerId, work) => await work(),
});
const untouched = <T extends object>(name: string) => new Proxy({} as T, { get: (_target, key) => assert.fail(`${name}.${String(key)} was read`) });

test('without the group command in the contract nothing of the group is built, started, written or closed', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-group-cutover-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'group-cutover-owner', true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const cutover = createHostProviderGroupCutover(untouched<HostProviderGroupRecoverySources>('recovery'), { entries: [] });
  assert.deepEqual([cutover.graphPorts, cutover.queuePorts, cutover.selectionPorts, cutover.linkPorts, cutover.hostingPorts], [{}, {}, {}, {}, {}]);
  cutover.start(untouched<HostProviderGroupHostServices>('services'), untouched<HostProviderGroupCutoverDeps>('deps'));
  assert.equal(cutover.owner(), null);
  assert.deepEqual([cutover.storage.groups.readProviderGroup('anthropic'), cutover.storage.bindings.readProviderGroupBinding('task')], [null, null]);
  await cutover.beforeOwnerChange();
  await cutover.ownerReady();
  await cutover.retire();
  await cutover.close();
  assert.deepEqual(fs.readdirSync(profile, { recursive: true }), []);
});

test('the contract that ships declares the group command, so every port the Host hands on is there before the owner starts', async () => {
  assert.deepEqual(HOST_IPC_ENTRIES.filter(entry => entry.channel === PROVIDER_GROUP_COMMAND_IPC.channel), [PROVIDER_GROUP_COMMAND_IPC]);
  const cutover = createHostProviderGroupCutover(null);
  assert.deepEqual([cutover.graphPorts, cutover.queuePorts, cutover.selectionPorts, cutover.linkPorts, cutover.hostingPorts].map(ports => Object.keys(ports).length > 0), [true, true, true, true, true]);
  await assert.rejects(cutover.hostingPorts.receiveGroupFastPolicy!('desk', { group: 'anthropic', revision: 1, allowFast: false }), /REMOTE_AGENT_UNAVAILABLE/);
  await assert.rejects(cutover.hostingPorts.forgetGroupFastPolicy!(['task']), /REMOTE_AGENT_UNAVAILABLE/);
  assert.equal(cutover.owner(), null);
});

test('a grouped task last run on another computer or a shared model is refused until the group executor claims it', () => {
  const executor = { open: false };
  const claims: object[] = [];
  type Store = Parameters<typeof createHostProviderGroupExecutionAdmission>[0];
  const admission = createHostProviderGroupExecutionAdmission({
    storage: {
      bindings: { readProviderGroupBinding: (id: string) => id === 'grouped' ? { providerId: 'anthropic', memberKey: 'member', at: 1 } : null },
      groups: { readProviderGroup: (id: string) => id === 'anthropic' ? { members: [] } : null },
    },
    execution: { send: { claim: (id: string, row: object) => { claims.push(row); return executor.open ? { id } : null; } } },
  } as unknown as Store);
  for (const agentDeviceId of ['device-b', 'share:abc']) {
    executor.open = false;
    assert.throws(() => admission.assertProviderExecutionSupported('grouped', 'anthropic', 'native', agentDeviceId), /does not yet support provider groups/);
    executor.open = true;
    assert.doesNotThrow(() => admission.assertProviderExecutionSupported('grouped', 'anthropic', 'native', agentDeviceId));
    assert.deepEqual(claims.splice(0), Array(2).fill({ providerId: 'anthropic', sdkSessionId: 'native', agentDeviceId }));
    executor.open = false;
    assert.doesNotThrow(() => admission.assertProviderExecutionSupported('alone', 'anthropic', 'native', agentDeviceId), 'a provider of the other computer that shares the name of a local group');
  }
  assert.throws(() => admission.assertProviderExecutionSupported('alone', 'anthropic', 'native'), /does not yet support provider groups/);
});

test('the timed resend starts once the account is ready and stops for an account change, a retirement and the Host stop', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-group-resend-'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'group-resend-owner', true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const cutover = createHostProviderGroupCutover(null);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let looks = 0;
  t.mock.method(cutover.storage.groups, 'listProviderGroups', () => { looks++; return {}; });
  const looksWithin = (ms: number) => { looks = 0; t.mock.timers.tick(ms); return looks; };
  await cutover.ownerReady();
  assert.equal(looksWithin(60_000), 0, 'nothing runs before the group is wired');
  cutover.start(ownerlessServices(profile), ownerlessDeps());
  for (const stop of ['beforeOwnerChange', 'retire', 'close'] as const) {
    await cutover.ownerReady();
    assert.equal(looksWithin(5_000), 1, stop);
    await cutover[stop]();
    assert.equal(looksWithin(600_000), 0, stop);
  }
  await cutover.ownerReady();
  assert.equal(looksWithin(600_000), 0, 'a ready step that finishes after the Host stopped starts nothing');
});

test('forgetting the Fast policy of no hosted tasks succeeds even before the group owner is there', async () => {
  const cutover = createHostProviderGroupCutover(null);
  await cutover.hostingPorts.forgetGroupFastPolicy!([]);
  await assert.rejects(cutover.hostingPorts.forgetGroupFastPolicy!(['task']), /REMOTE_AGENT_UNAVAILABLE/);
});
