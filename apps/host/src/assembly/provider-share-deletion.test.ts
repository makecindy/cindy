import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProviderShareOwned } from '@cindy/device-link';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createRemoteProviderAccessStore } from '../../../desktop/src/main/maker-host/remoteProviderAccessStoreCore.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { pluginEngineProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import { createHostShareDeletion, type HostShareDeletionService } from './provider-share-deletion.js';

const LEGACY = '["legacy","global"]', ENCRYPTED = '[2,"public:test","root","global"]';
const PROVIDER = 'anthropic', DEVICE = 'this-computer', PLUGIN = pluginEngineProviderId('sample:engine');
type Instance = NonNullable<ReturnType<HostShareDeletionService['current']>>;

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-deletion-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'share-deletion-owner', true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const openStore = () => createRemoteProviderAccessStore({ withAvailabilityPolicyMutation: async (_providerId, work) => work() });
  const share = (shareId: string, memberId: string) => ({ shareId, providerId: PROVIDER, hostDeviceId: DEVICE,
    members: [{ memberId }], requests: [], links: [] }) as unknown as ProviderShareOwned;
  const state = {
    store: openStore() as ReturnType<typeof openStore> | null, reachable: true, offered: true, unread: '', reads: 0, lists: 0,
    shares: [share('old', 'old-member'), share('sealed', 'sealed-member')], removed: [] as string[], refuse: false,
    hosted: false, routeLoads: 0,
  };
  const keys = { [LEGACY]: 'legacy-list', [ENCRYPTED]: 'encrypted-list' };
  const sourceOf = (id: string) => id === 'sealed' ? keys[ENCRYPTED] : keys[LEGACY];
  const confirmed = (key: string) => key !== state.unread;
  const instance = {
    reachable: () => state.reachable,
    check() { if (!state.reachable) throw new Error('not ready'); },
    vault: { routeView: {
      source(id: string) { state.reads++; return id === 'sealed' ? ENCRYPTED : LEGACY; },
      nextSource: () => ENCRYPTED,
      lists: () => Object.entries(keys).map(([source, key]) => ({ source, key })),
    } },
    command: {
      ownerStamp: () => ({ dataOwnerId: 'share-deletion-owner', ownerGeneration: 1 }),
      owner: {
        capture: () => () => {}, assertCurrent() {}, forcesLegacy: () => state.routeLoads > 0 && state.hosted,
        async list() {
          state.lists++;
          return { shares: structuredClone(state.shares.filter(row => confirmed(sourceOf(row.shareId)))), sourceOf, confirmed };
        },
      },
      withdrawal: (registration, action) => ({
        registration, assertCurrent() {},
        async prepare(raw) {
          return { async commit() {
            if (state.refuse) throw new Error('refused');
            state.removed.push(`${action}:${String(raw.memberId)}:${String(raw.status)}`);
            state.shares = state.shares.filter(row => row.members[0]?.memberId !== raw.memberId);
          } };
        },
      }),
    },
  } as Instance;
  let service: HostShareDeletionService | null = { current: () => instance };
  const deletion = createHostShareDeletion({
    region: 'global', access: () => state.store, service: () => service, selfDeviceId: () => DEVICE, endpoint: () => 'https://relay.example',
    pluginOffered: () => state.offered, afterPolicyChanges: work => work(), warn() {},
  });
  t.after(() => deletion.close());
  for (const id of [PROVIDER, PLUGIN]) await state.store!.setRemoteProviderInvocationEnabled(id, true);
  const deleteAndAddBack = async (id = PROVIDER) => {
    state.store!.stageRemoteProviderAccessClear(id);
    await state.store!.setRemoteProviderInvocationEnabled(id, true);
  };
  const settle = async () => { for (let turns = 0; turns < 60; turns++) await Promise.resolve(); };
  return { state, deletion, deleteAndAddBack, settle, openStore, detach: () => { service = null; } };
}

const answers = ({ deletion }: Awaited<ReturnType<typeof fixture>>) => ({
  old: deletion.shareAllowed(PROVIDER, 'old'), sealed: deletion.shareAllowed(PROVIDER, 'sealed'),
  published: deletion.legacyAllowed(PROVIDER), link: deletion.linkAllowed(PROVIDER),
});

test('each kind of access reopens only when the source it belongs to is confirmed withdrawn', async t => {
  const f = await fixture(t);
  assert.deepEqual(answers(f), { old: true, sealed: true, published: true, link: true });
  assert.equal(f.state.reads, 0);
  await f.deleteAndAddBack();
  assert.deepEqual(answers(f), { old: false, sealed: false, published: false, link: false });
  f.state.unread = 'encrypted-list';
  f.deletion.ready();
  await f.settle();
  assert.deepEqual(answers(f), { old: true, sealed: false, published: true, link: false });
  await assert.rejects(f.deletion.beforeLink(PROVIDER, async () => {}), { code: 'DEVICE_LINK_NOT_CONNECTED' });
  f.state.unread = '';
  await f.deletion.beforeLink(PROVIDER, async () => {});
  assert.deepEqual(answers(f), { old: true, sealed: true, published: true, link: true });
  assert.deepEqual(f.state.removed, ['set-member:old-member:remove', 'set-member:sealed-member:remove']);
});

test('a connection hosted by the organization waits for the ordinary channel, because its new links always go there', async t => {
  const f = await fixture(t);
  const beforeLink = () => f.deletion.beforeLink(PROVIDER, async () => { f.state.routeLoads++; });
  f.state.hosted = true;
  await beforeLink();
  assert.equal(f.state.routeLoads, 0);
  await f.deleteAndAddBack();
  f.state.unread = 'legacy-list';
  await assert.rejects(beforeLink(), { code: 'DEVICE_LINK_NOT_CONNECTED' });
  assert.deepEqual(answers(f), { old: false, sealed: true, published: false, link: false });
  f.state.unread = 'encrypted-list';
  await f.deleteAndAddBack();
  await beforeLink();
  assert.deepEqual(answers(f), { old: true, sealed: false, published: true, link: true });
});

test('without a running share service, or without the permission store, a deleted connection stays closed', async t => {
  const f = await fixture(t);
  await f.deleteAndAddBack();
  f.detach();
  assert.deepEqual([f.deletion.shareAllowed(PROVIDER, 'old'), f.deletion.linkAllowed(PROVIDER)], [false, false]);
  f.deletion.ready();
  await f.settle();
  assert.equal(f.state.lists, 0);
  f.state.store = null;
  assert.deepEqual(answers(f), { old: false, sealed: false, published: false, link: false });
});

test('a plugin engine admits guests only while it is offered to them, and a deleted one follows the same withdrawal rule', async t => {
  const f = await fixture(t);
  assert.equal(f.deletion.shareAllowed(PLUGIN, 'old'), true);
  f.state.offered = false;
  assert.equal(f.deletion.shareAllowed(PLUGIN, 'old'), false);
  f.state.offered = true;
  await f.deleteAndAddBack(PLUGIN);
  assert.equal(f.deletion.shareAllowed(PLUGIN, 'old'), false);
});

test('a refused withdrawal is tried again on the timer alone, waits while the service is out of reach, and stops once it is closed', async t => {
  const f = await fixture(t);
  f.state.refuse = true;
  await f.deleteAndAddBack();
  t.mock.timers.tick(60_000);
  await f.settle();
  assert.deepEqual([f.state.lists > 0, f.state.removed, answers(f).old], [true, [], false]);
  f.state.refuse = false;
  f.state.reachable = false;
  const asked = f.state.lists;
  t.mock.timers.tick(60_000);
  await f.settle();
  assert.equal(f.state.lists, asked);
  f.state.reachable = true;
  f.state.store = f.openStore();
  for (let minutes = 0; minutes < 8; minutes++) {
    t.mock.timers.tick(60_000);
    await f.settle();
  }
  assert.deepEqual([f.state.removed.length, answers(f).old], [2, true]);
  f.deletion.close();
  await f.deleteAndAddBack();
  t.mock.timers.tick(600_000);
  await f.settle();
  assert.equal(f.state.removed.length, 2);
});

test('checking the same share many times in one step opens the share vault once', async t => {
  const f = await fixture(t);
  await f.deleteAndAddBack();
  for (let checks = 0; checks < 50; checks++) f.deletion.shareAllowed(PROVIDER, 'old');
  assert.equal(f.state.reads, 1);
  await Promise.resolve();
  f.deletion.shareAllowed(PROVIDER, 'old');
  assert.equal(f.state.reads, 2);
});
