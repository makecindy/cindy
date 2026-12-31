import { expect, it, vi } from 'vitest';
import { createSetupMigrationActions } from '../setupMigrationActionsCore.js';
import { createSetupMigrationService, type SetupMigrationServiceDeps, type PersistedSetupMigrationState } from '../service.js';
import { snapshot } from './fixtures.js';

function fixture() {
  let document = {}, owner = 'one', online = true, transfers = 0;
  let state: PersistedSetupMigrationState = { lastRun: null, suggestionDismissed: false };
  const listDevices = vi.fn(async () => [{ deviceId: 'old', platform: 'darwin', name: 'Mac', isSelf: false,
    online, controlEnabled: true, remoteControlEnabled: true, lastSeenAt: null }]);
  const invokeRemote: SetupMigrationServiceDeps['invokeRemote'] = vi.fn(async (_id, request) =>
    request.action === 'caps' ? { setupSnapshot: 1 } : snapshot());
  const deps = {
    platform: 'darwin', now: Date.now, ownerKey: () => owner, listDevices, invokeRemote,
    looksNew: async () => true, legacyMigrated: () => false, checklistItemDone: () => null,
    targetGhosts: () => [], settingsGroups: [], catalog: async () => new Map(), marketNames: async () => new Set(),
    localSkills: async () => new Map(), mcpIds: async () => new Set(), providerIds: async () => new Set(),
    sshHostIds: async () => new Set(), builtinTools: async () => new Map(), builtinKeys: () => new Set(),
    access: () => ({ remoteControlEnabled: false, keepAwake: false }), readState: () => state,
    writeState: async (next: PersistedSetupMigrationState) => { state = next; },
    transfer: () => { transfers++; throw Error('unexpected transfer'); },
    apply: new Proxy({} as SetupMigrationServiceDeps['apply'], { get() { throw Error('unexpected import'); } }),
    source: new Proxy({} as SetupMigrationServiceDeps['source'], { get() { throw Error('unexpected source read'); } }),
  } as SetupMigrationServiceDeps;
  const service = createSetupMigrationService(deps);
  function scope() {
    const original = document, origin = owner;
    const check = () => { if (owner !== origin || original !== document) throw Error('expired'); };
    return { document, senderId: 5, generation: 1, assertCurrent: check, assertDelivery: check };
  }
  return { actions: createSetupMigrationActions(service), service, scope, deps, listDevices,
    navigate() { document = {}; }, switchOwner() { owner = 'two'; }, disconnect() { online = false; },
    transfers: () => transfers, state: () => state };
}

it('drops a late device list and a preview whose caller changed, and refuses an old document plan', async () => {
  const f = fixture();
  const original = f.scope();
  const pending = f.actions.sources(original);
  f.switchOwner();
  await expect(pending).rejects.toThrow();
  const remote = f.deps.invokeRemote;
  f.deps.invokeRemote = async (id, request) => {
    const answer = await remote(id, request);
    if (request.action === 'snapshot') f.navigate();
    return answer;
  };
  await expect(f.actions.preview(f.scope(), 'old')).rejects.toThrow();
  f.deps.invokeRemote = remote;
  const plan = await f.actions.preview(f.scope(), 'old', { forceRefresh: true });
  f.navigate();
  await expect(f.service.apply({ planId: plan.planId, keys: [], approvedPluginKeys: [] }, 5,
    async () => { throw Error('unexpected prompt'); }, () => {})).rejects.toThrow('expired');
  expect(f.transfers()).toBe(0);
});

it('coalesces the original document probe and preserves a newer dismissal during first run', async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.deps.looksNew = async () => { entered.resolve(); await release.promise; return true; };
  const saved = vi.spyOn(f.deps, 'writeState');
  const first = f.actions.guide(f.scope()), second = f.actions.guide(f.scope());
  await entered.promise;
  await f.actions.dismiss(f.scope(), { kind: 'checklist' });
  release.resolve();
  expect(await first).toMatchObject({ show: false });
  expect(await first).toEqual(await second);
  expect(saved).toHaveBeenCalledTimes(1);
  expect(f.state()).toMatchObject({ suggestionDismissed: true, pendingMigrationOffer: false });
  f.disconnect();
  expect(await f.actions.guide(f.scope(), { pendingOnly: true })).toMatchObject({ show: false });
  expect(await f.actions.guide(f.scope(), { recheck: true })).toMatchObject({ migration: false });
  expect(f.transfers()).toBe(0);
});

it('migrates the bot pending task open target preference through the portable renderer whitelist', async () => {
  const f = fixture();
  f.deps.invokeRemote = async (_id, request) =>
    request.action === 'caps' ? { setupSnapshot: 1 } : snapshot({
      rendererPrefs: {
        'bots.sidebar.pendingTaskOpenTarget': 'main',
        'bots.chat.showReplyTarget': 'false',
        'notifications.agentIslandDisplayTarget': 'display-1234',
      },
    });
  const plan = await f.actions.preview(f.scope(), 'old');
  expect(plan.rendererPrefs).toEqual({
    key: 'renderer-prefs',
    state: 'ready',
    values: {
      'bots.sidebar.pendingTaskOpenTarget': 'main',
      'bots.chat.showReplyTarget': 'false',
    },
  });
  expect(f.transfers()).toBe(0);
});
