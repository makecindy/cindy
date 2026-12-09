import { bindRosterCallback } from './rosterCallbackFixture.js';
import fs from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

it('leaves resident startup to Host in client mode and starts it locally in embedded mode', () => {
  const start = vi.fn();
  const available = vi.fn(() => true);
  let client = true;
  const { spawnIfResident } = createGhostProductionCallbacks<{ spawnIfResident(ghost: unknown): void }>({
    functions: ['spawnIfResident'],
  })({ isHostClientMode: () => client, isHostRosterConfirmed: () => false, spawnResidentGhost: start, installedGhostStoragePart: () => 'package',
    subscribedEventPluginIds: () => new Set(), nodeRuntimeBrokerSingleton: null, isGhostAvailableForActiveSession: available });
  spawnIfResident({ enabled: true });
  expect(available).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  client = false;
  spawnIfResident({ enabled: true });
  expect(start).toHaveBeenCalledOnce();
});

it('completes client post-commit without provisioning locally, even with an active owner', async () => {
  const source = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const start = source.indexOf('stableOwnerPostCommitTask = async');
  const task = ts.transpileModule(source.slice(start, source.indexOf('\n  };', start) + 5), {}).outputText;
  const warm = vi.fn();
  const deps = { isHostClientMode: () => true, warmRuntimePluginSettings: warm,
    scheduleHandoffSweep() {}, scheduleBuiltinReconcile: async () => 'deferred' };
  const execute = new Function(...Object.keys(deps), 'let stableOwnerPostCommitTask;\n' +
    task + ';return stableOwnerPostCommitTask;')(...Object.values(deps));
  await expect(execute('login', { dataOwnerId: 'one', scopeKey: 'one' })).resolves.toBe('completed');
  expect(warm).not.toHaveBeenCalled();
});

it('notifies about both replaced and removed builtins after provisioning commits', async () => {
  const notify = vi.fn();
  const { reconcileBuiltinGhostsLocked } = createGhostProductionCallbacks<{
    reconcileBuiltinGhostsLocked(reason: string, owner: string, manager: unknown, mutation: unknown): Promise<boolean>;
  }>({ functions: ['reconcileBuiltinGhostsLocked'] })({
    notifyHostRosterChanged: notify, RENAMED_BUILTIN_GHOSTS: [], RETIRED_BUILTIN_GHOSTS: [],
    provisionBuiltinGhosts: async () => ({ installed: [], updated: [{ id: 'replace' }], removed: ['remove'], approved: [] }),
    builtinSeedRootDirs: () => [], brainRootDir: () => '', currentProvisionIdentity: () => ({}),
    broadcastGhostsChanged: vi.fn(), log: { info: vi.fn() },
  });
  await reconcileBuiltinGhostsLocked('restore', 'owner', { list: () => [] }, {});
  expect(notify.mock.calls).toEqual([['builtin-update', ['replace'], 'owner'], ['builtin-remove', ['remove'], 'owner']]);
});

it('notifies a library reattachment only when the swap has committed', async () => {
  const notify = vi.fn();
  const { withLibrariesHeld } = createGhostProductionCallbacks<{
    withLibrariesHeld(from: string, to: string, run: () => Promise<number>): Promise<number>;
  }>({ functions: ['withLibrariesHeld'] })({ notifyHostRosterChanged: notify, getGhostLibrarySlot: () => ({}),
    findGhostForInstanceId: () => null, getActiveAppSession: () => ({ dataOwnerId: 'one' }),
    LibrarySwapNeedsRestartError: class extends Error {},
    withPluginHeldForLibrarySwap: (_ports: unknown, run: () => Promise<number>) => run(),
  });
  await expect(withLibrariesHeld('old', 'new', async () => { throw new Error('failed'); })).rejects.toThrow('failed');
  expect(notify).not.toHaveBeenCalled();
  await expect(withLibrariesHeld('old', 'new', async () => 1)).resolves.toBe(1);
  expect(notify).toHaveBeenCalledWith('library-reattach', ['new'], 'one');
});

it('sends a namespace commit for the committing owner before scheduling its runtime refresh', () => {
  const notify = vi.fn();
  const queue = vi.fn();
  const committed = bindRosterCallback(new URL('../index.ts', import.meta.url), 'onNamespaceCommitted', {
    getActiveAppSession: () => ({ dataOwnerId: 'one' }), notifyHostRosterChanged: notify,
    revokeLegacyGhostProtocolPartition() {}, getNamespaceMigrationHost: () => ({
      forgetOfflineResident() {}, clearPendingResidentMigrationRetry() {},
    }), activeOwnerScopeKey: () => 'one', queueMicrotask: queue,
  });
  committed('fixture', 'local');
  expect(notify).toHaveBeenCalledWith('namespace-migration', ['fixture'], 'one');
  expect(notify).toHaveBeenCalledBefore(queue);
});
