import assert from 'node:assert/strict';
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
    residentStateDir: '',
    listProviders: async () => [],
    restoreArchivedSessionForSend: async () => {},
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
