import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { Schedule } from '@cindy/maker-scheduler';
import { LEGACY_FEISHU_PLUGIN_ID, PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';

import type { GhostFirstPartyFactsIdentity } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyFacts.js';
import {
  OTHER_ORG_ACCOUNT,
  OTHER_SHA256,
  XD_ACCOUNT,
  localInstall,
  publicFeishuInstall,
  scriptGhostTrustHarness,
  xdFeishuInstall,
  type ScriptGhostInstallFixture,
} from '../../../desktop/src/main/cindy-brain/__tests__/scriptGhostTrustFixture.js';
import { findInstalledGhostByInstanceId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostSchedulerScriptBroker } from './scheduler-script-broker.ts';

const PUBLIC_KEY = '_root__' + PUBLIC_FEISHU_PLUGIN_ID;
const SCHEDULE = { id: 'schedule-1', name: 'feishu digest', workingDir: '' } as Schedule;

function hostXdFeishuInstall(overrides: Parameters<typeof xdFeishuInstall>[0] = {}): ScriptGhostInstallFixture {
  return xdFeishuInstall({ ...overrides, ghost: { instanceKey: LEGACY_FEISHU_PLUGIN_ID, ...overrides.ghost } });
}

async function readRecentChats(installs: readonly ScriptGhostInstallFixture[], account: GhostFirstPartyFactsIdentity) {
  const harness = scriptGhostTrustHarness(installs, account);
  const ghosts = installs.map(entry => entry.ghost);
  const installAt = (instance: string) => installs.find(entry => installedGhostStoragePart(entry.ghost) === instance);
  const dispatched: string[] = [];
  const registered: string[] = [];
  const plugins = {
    current: () => true,
    getGhost: (id: string) => findInstalledGhostByInstanceId(ghosts, id) ?? null,
    availableGhosts: () => ghosts,
    identity: {
      loadFirstPartyFacts(instance: string) {
        const entry = installAt(instance);
        assert.ok(entry, instance);
        return harness.loadFacts(entry.ghost);
      },
    },
    manager: { isPendingLegacyNamespace: () => false },
    authorization: {
      oauth: {
        listAccounts: (instance: string) => installAt(instance)?.accountConnected
          ? [{ isDefault: true, status: 'connected' }] : [],
      },
    },
    cards: {
      registerCall(_callId: string, info: { ghostId: string }) { registered.push(info.ghostId); },
      finalizeCall() {},
    },
    dispatcher: {
      async callGhostTool(call: { ghostId: string }) {
        dispatched.push(call.ghostId);
        return { ok: true, result: { data: { servedBy: call.ghostId } } };
      },
    },
  };
  const broker = createHostSchedulerScriptBroker({
    plugins: () => plugins as never,
    residentLeaseStore: {
      read: async () => null,
      takeover: async () => { throw new Error('Unexpected resident takeover'); },
      update: async () => { throw new Error('Unexpected resident update'); },
      deleteForSchedule: async () => { throw new Error('Unexpected resident deletion'); },
    },
    scriptStateDir: '',
    listProviders: async () => [],
    restoreArchivedSessionForSend: async () => {},
    usage: { deviceLink: () => null, held: () => false, holdGeneration: () => 0, selfDeviceId: () => null },
  });
  const call = broker.call(
    { method: 'feishu.recent_chats', params: {} },
    new Set(['feishu.read'] as const),
    { schedule: SCHEDULE, runId: 'run-1' },
  );
  return { call, dispatched, registered };
}

test('Host serves feishu.read from the trusted public feishu install outside the XD organization', async () => {
  const { call, dispatched, registered } = await readRecentChats([publicFeishuInstall()], OTHER_ORG_ACCOUNT);
  assert.deepEqual(await call, { servedBy: PUBLIC_KEY });
  assert.deepEqual(dispatched, [PUBLIC_KEY]);
  assert.deepEqual(registered, [PUBLIC_KEY]);
});

test('Host keeps serving feishu.read from a trusted xd-feishu install alone', async () => {
  const { call, dispatched } = await readRecentChats([hostXdFeishuInstall()], XD_ACCOUNT);
  assert.deepEqual(await call, { servedBy: LEGACY_FEISHU_PLUGIN_ID });
  assert.deepEqual(dispatched, [LEGACY_FEISHU_PLUGIN_ID]);
});

for (const [origin, build] of [
  ['a sideloaded package replacing the market release', () => publicFeishuInstall({ approvedPackageSha256: OTHER_SHA256 })],
  ['a local install', () => localInstall(PUBLIC_FEISHU_PLUGIN_ID)],
  ['a disabled public install', () => publicFeishuInstall({ ghost: { enabled: false } })],
] as const) {
  test(`Host rejects ${origin} like an unknown plugin`, async () => {
    const { call, dispatched, registered } = await readRecentChats([build()], OTHER_ORG_ACCOUNT);
    await assert.rejects(call, { code: 'GHOST_NOT_FOUND' });
    assert.deepEqual(dispatched, []);
    assert.deepEqual(registered, []);
  });
}

test('Host prefers the public install and uses xd-feishu only when it alone is connected', async () => {
  const preferred = await readRecentChats([hostXdFeishuInstall(), publicFeishuInstall()], XD_ACCOUNT);
  await preferred.call;
  assert.deepEqual(preferred.dispatched, [PUBLIC_KEY]);
  const fallback = await readRecentChats(
    [hostXdFeishuInstall(), publicFeishuInstall({ accountConnected: false })], XD_ACCOUNT,
  );
  await fallback.call;
  assert.deepEqual(fallback.dispatched, [LEGACY_FEISHU_PLUGIN_ID]);
});

test('the Host broker reads subscription usage from another computer through the wired usage ports', async t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-script-usage-'));
  configureUserDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => {
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const sent: unknown[][] = [];
  const access = Object.assign(() => {}, { assertDeliveryCurrent() {} });
  const deviceLink = {
    captureRemoteAgentAccess: () => access,
    async invokeRemoteAgent(peer: string, channel: string, args: unknown[], options?: { beforeDispatch?: () => void }) {
      options?.beforeDispatch?.();
      sent.push([peer, channel, args]);
      return { ok: true as const, result: { accounts: [] } };
    },
  };
  const base = { plugins: () => null, listProviders: async () => [], restoreArchivedSessionForSend: async () => {} };
  const wired = createHostSchedulerScriptBroker({ ...base, residentLeaseStore: {
    read: async () => null,
    takeover: async () => { throw new Error('Unexpected resident takeover'); },
    update: async () => { throw new Error('Unexpected resident update'); },
    deleteForSchedule: async () => { throw new Error('Unexpected resident deletion'); },
  }, scriptStateDir: '', usage: {
    deviceLink: () => deviceLink, held: () => false, holdGeneration: () => 0, selfDeviceId: () => 'host-self',
  } });
  const granted = new Set(['usage.read'] as const);
  const context = { schedule: SCHEDULE, runId: 'run-1' };
  assert.deepEqual(await wired.call({ method: 'usage.get_subscription_usage', params: { device: 'desk-2' } }, granted, context),
    { scope: 'remote', device: 'desk-2', accounts: [] });
  assert.equal(sent.length, 1);
  await assert.rejects(wired.call({ method: 'usage.get_provider_group', params: { providerId: 'anthropic', device: 'desk-2' } },
    granted, context), (error: { code?: string }) => error.code === 'UNSUPPORTED_CAPABILITY');
  assert.equal(sent.length, 1);
  const unlinked = createHostSchedulerScriptBroker({ ...base, residentLeaseStore: {
    read: async () => null,
    takeover: async () => { throw new Error('Unexpected resident takeover'); },
    update: async () => { throw new Error('Unexpected resident update'); },
    deleteForSchedule: async () => { throw new Error('Unexpected resident deletion'); },
  }, scriptStateDir: '', usage: {
    deviceLink: () => null, held: () => false, holdGeneration: () => 0, selfDeviceId: () => 'host-self',
  } });
  await assert.rejects(unlinked.call({ method: 'usage.get_subscription_usage', params: { device: 'desk-2' } }, granted, context),
    (error: { code?: string }) => error.code === 'REMOTE_UNAVAILABLE');
});
