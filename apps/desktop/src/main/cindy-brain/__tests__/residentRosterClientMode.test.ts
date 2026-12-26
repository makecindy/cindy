import { PluginLifecycleInvalidated, PluginRetirement } from '../pluginRetirement.js';
import { isResidentBrowserGhost } from '../residentGhost.js';
import { withBuiltinChange, type provisionManagedBuiltin } from '../restoreBuiltinPluginCore.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { bindRosterCallback } from './rosterCallbackFixture.js';
import fs from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const bindManagedBuiltinProvision = createGhostProductionCallbacks<{
  provisionManagedBuiltin: typeof provisionManagedBuiltin;
}>({ source: new URL('../restoreBuiltinPluginCore.ts', import.meta.url), functions: ['provisionManagedBuiltin'] });

const bindBuiltinReconcile = createGhostProductionCallbacks<{
  reconcileBuiltinGhostsLocked(reason: string, owner: string, manager: unknown, mutation: unknown): Promise<boolean>;
}>({ functions: ['reconcileBuiltinGhostsLocked', 'applyBuiltinGhostReconcile'] });

function createBuiltinReconcile(deps: Record<string, unknown>) {
  return bindBuiltinReconcile({ ...deps, withBuiltinChange, ...bindManagedBuiltinProvision({
    provisionBuiltinGhosts: deps.provisionBuiltinGhosts,
  }) });
}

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
  const { reconcileBuiltinGhostsLocked } = createBuiltinReconcile({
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

it('notifies the Host when only the builtin approval was repaired', async () => {
  const notify = vi.fn();
  const approve = vi.fn(async () => true);
  const { reconcileBuiltinGhostsLocked } = createBuiltinReconcile({
    notifyHostRosterChanged: notify, RENAMED_BUILTIN_GHOSTS: [], RETIRED_BUILTIN_GHOSTS: [],
    provisionBuiltinGhosts: async () => ({ installed: [], updated: [], removed: [], approved: [{ id: 'fixed' }],
      approvedInstallRelIds: { fixed: 'fixed' }, approvedSourceDirs: { fixed: 'seed' } }),
    path: { join: () => 'fixed' }, hasDisabledMarker: () => false, quenchedResidentBuiltinIds: new Set(['fixed']),
    builtinSeedRootDirs: () => [], brainRootDir: () => '', currentProvisionIdentity: () => ({}),
    broadcastGhostsChanged() {}, log: { info() {} },
  });
  await reconcileBuiltinGhostsLocked('restore', 'one', { list: () => [], readInstanceForContent: () => null,
    findInstalledInstance: () => null }, { approveTrustedBundledInstall: approve });
  expect(notify).toHaveBeenCalledWith('builtin-update', ['fixed'], 'one');
  expect(approve).toHaveBeenCalledBefore(notify);
});

it('restarts a previously running on-demand node after a library swap in client mode', async () => {
  const recover = vi.fn(async () => {});
  const ghost = { enabled: true, manifest: { id: 'demand', node: { lifecycle: 'on-demand' } } };
  const { withLibrariesHeld } = createGhostProductionCallbacks<{
    withLibrariesHeld(from: string, to: string, run: () => Promise<number>): Promise<number>;
  }>({ functions: ['withLibrariesHeld', 'spawnIfResident'] })({
    isHostClientMode: () => true, getGhostLibrarySlot: () => ({}), findGhostForInstanceId: () => ghost,
    getActiveAppSession: () => ({ dataOwnerId: 'one' }), ownerScopedGhostPartitionForInstalledGhost: () => 'partition',
    isGhostAvailableForActiveSession: () => true, getGhostNodeRuntimeBroker: () => ({ startForRecovery: recover }),
    withPluginHeldForLibrarySwap: (p: { restartRuntime(state: unknown): void }, run: () => Promise<number>) => {
      p.restartRuntime({ node: true, browser: false }); return run();
    },
  });
  await withLibrariesHeld('old', 'demand', async () => 1);
  expect(recover).toHaveBeenCalledExactlyOnceWith(ghost);
});

it('hands newly recovered legacy residents to Host and resumes a relocated local on-demand worker', async () => {
  const notify = vi.fn();
  const recover = vi.fn(async () => {});
  const ghost = (id: string, dir: string, lifecycle: string) => ({ dir, enabled: true, manifest: { id, node: { lifecycle } } });
  const old = ghost('demand', '/old', 'on-demand');
  const next = ghost('demand', '/new', 'on-demand');
  const fresh = ghost('restored', '/restored', 'resident');
  const owner = { mode: 'cloud', dataOwnerId: 'one' };
  const roster = vi.fn().mockReturnValueOnce([old]).mockReturnValue([next, fresh]);
  const { retryLegacyGhostRecoveryForActiveSession } = createGhostProductionCallbacks<{
    retryLegacyGhostRecoveryForActiveSession(): Promise<unknown>;
  }>({ functions: ['retryLegacyGhostRecoveryForActiveSession', 'spawnIfResident'], initialize: 'let brainRootCache;' })({
    notifyHostRosterChanged: notify, isHostClientMode: () => true, captureGhostMutationOwner: () => owner,
    getActiveAppSession: () => owner, beginGhostMutation: () => () => {}, isAppSessionBoundaryPending: () => false,
    isSameAppSession: () => true, getLegacyGhostRecoveryStatusForActiveSession: () => ({ canRetry: true }),
    getGhostManager: () => ({ list: roster }), listLegacyGhostPluginSources: () => [{ id: 'demand', dir: '/old' }],
    listLegacyGhostTombstoneRoots: () => [], listEligibleBuiltinCommands: () => [], builtinSeedRootDirs: () => [],
    currentProvisionIdentity: () => ({}), app: { getPath: () => '' }, log: {}, path: { resolve: (p: string) => p },
    getGhostRuntime: () => ({ stateOf: () => 'off', stop() {} }), getGhostNodeRuntimeBroker: () => ({
      stateOf: () => 'running', stop() {}, startForRecovery: recover }),
    recoverLegacyGhostPlugins: async () => ({ moved: 2 }), scheduleBuiltinReconcile: async () => 'completed',
    ensureGhostProtocolRegistered() {}, isGhostAvailableForActiveSession: () => true, broadcastGhostsChanged() {},
  });
  await retryLegacyGhostRecoveryForActiveSession();
  expect(recover).toHaveBeenCalledExactlyOnceWith(next);
  expect(notify).toHaveBeenCalledWith('legacy-restore', ['demand', 'restored'], 'one');
});


it.each(['repair', 'replace', 'remove', 'unchanged', 'drain-error', 'approve-error'] as const)('keeps builtin %s under retirement until its receipt settles', async kind => {
  let ghost: InstalledGhost | null = { dir: '/plugins/builtin', enabled: true,
    manifest: { schemaVersion: 2, id: 'builtin', name: 'Builtin', version: '1', kind: 'chip', entry: 'main.js' },
    approval: { state: 'approved', revision: 'old' } };
  const manifest = ghost.manifest;
  const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ghost?.approval.state === 'approved'
    ? { owner: 'owner', revision: ghost.approval.revision } : null,
    scopeOwner: () => 'owner', invalidate() {}, revoke: async () => { if (kind === 'drain-error') throw new Error('drain failed'); } });
  const old = gate.begin('builtin'); old.release();
  const blocked = () => {
    expect(old.generationCurrent()).toBe(false);
    expect(gate.admit('builtin')).not.toBeNull();
    expect(() => gate.begin('builtin')).toThrow(PluginLifecycleInvalidated);
  };
  const start = vi.fn(() => { expect(gate.admit('builtin')).toBeNull(); });
  const manager = { list: () => ghost ? [ghost] : [], readInstanceForContent: () => ({ instanceKey: 'builtin' }),
    findInstalledInstance: () => ghost };
  const mutation = {
    removeInstallApproval: async () => { blocked(); ghost = { ...ghost!, approval: { state: 'invalid' } }; return true; },
    uninstall: async () => { blocked(); ghost = null; return { ok: true }; },
    approveTrustedBundledInstall: async (_manifest: unknown, _enabled: boolean, options: { beforeChange?: () => Promise<void> }) => {
      if (kind === 'unchanged') return false;
      await options.beforeChange?.(); blocked();
      if (kind === 'approve-error') throw new Error('receipt write failed');
      ghost = { ...ghost!, approval: { state: 'approved', revision: 'new' } }; blocked(); return true;
    },
  };
  const { reconcileBuiltinGhostsLocked } = createBuiltinReconcile({
    pluginRetirement: gate, RENAMED_BUILTIN_GHOSTS: [], RETIRED_BUILTIN_GHOSTS: [],
    provisionBuiltinGhosts: async (ports: { beforeReplace(id: string, rel: string): Promise<void>; beforeRemove(id: string, rel: string): Promise<void> }) => {
      if (kind === 'replace') await ports.beforeReplace('builtin', 'builtin');
      if (kind === 'remove') await ports.beforeRemove('builtin', 'builtin');
      return { installed: [], updated: [], removed: kind === 'remove' ? ['builtin'] : [],
        approved: kind === 'remove' ? [] : [manifest], approvedInstallRelIds: { builtin: 'builtin' }, approvedSourceDirs: { builtin: 'seed' } };
    },
    path: { join: () => 'builtin' }, hasDisabledMarker: () => false, quenchedResidentBuiltinIds: new Set(),
    builtinSeedRootDirs: () => [], brainRootDir: () => '', currentProvisionIdentity: () => ({}),
    broadcastGhostsChanged() {}, log: { info() {}, warn() {} }, spawnIfResident: start, isResidentBrowserGhost,
    getGhostRuntime: () => ({ stop() {} }), getGhostNodeRuntimeBroker: () => ({ stop() {} }),
    stopPluginAppInstance: async () => {}, getGhostAgentSlot: () => ({ clearGhost() {} }), getGhostErrandSlot: () => ({ clearGhost() {} }),
  });
  const repair = reconcileBuiltinGhostsLocked('repair', 'owner', manager, mutation);
  if (kind === 'drain-error') {
    await expect(repair).rejects.toThrow('drain failed');
    expect(ghost?.approval).toEqual({ state: 'approved', revision: 'old' });
    expect(start).not.toHaveBeenCalled();
    expect(gate.admit('builtin')).not.toBeNull();
    return;
  }
  await repair;
  if (kind === 'unchanged') { expect(old.generationCurrent()).toBe(true); expect(start).not.toHaveBeenCalled(); }
  else {
    expect(old.generationCurrent()).toBe(false);
    if (kind !== 'remove' && kind !== 'approve-error') { expect(start).toHaveBeenCalledOnce(); expect(gate.admit('builtin')).toBeNull(); }
    else expect(start).not.toHaveBeenCalled();
  }
});
