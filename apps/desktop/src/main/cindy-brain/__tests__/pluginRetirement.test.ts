import { createGhostProductionCallbacks, hostAgentRequests, hostCardDelivery } from './ghostProductionCallbacksFixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { projectGhostRoster } from '../../../../../host/src/plugins/roster-changed.js';
import { setPluginEnabled } from '../pluginEnableService.js';
import { PluginLifecycleInvalidated, PluginRetirement } from '../pluginRetirement.js';
import { GhostConfirmDialogBridge } from '../ghostConfirmDialogBridge.js';
import { GhostFormDialogBridge } from '../ghostFormDialogBridge.js';
import { GhostConfirmSlot } from '../confirmSlot.js';
import { GhostFormSlot } from '../formSlot.js';
import { GhostRuntime } from '../runtime/GhostRuntime.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

const ghost = { dir: '/anonymous/plugin', enabled: true,
  approval: { state: 'approved', revision: 'r1' },
  manifest: { schemaVersion: 2, id: 'anonymous', name: 'Anonymous', version: '1', kind: 'chip', entry: 'main.js', confirm: true },
} as InstalledGhost;
function deferred() { let resolve!: () => void; const promise = new Promise<void>(ok => { resolve = ok; }); return { promise, resolve }; }
function setup(revoke = async (_id: string) => {}) {
  let owner = 'account-A', revision = 'r1';
  const invalidate = vi.fn();
  const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner, revision }), revoke, invalidate, timeoutMs: 100 });
  return { gate, invalidate, owner: (value: string) => { owner = value; }, revision: (value: string) => { revision = value; } };
}
afterEach(() => vi.useRealTimers());

describe('instance retirement', () => {
  it('protects outstanding operations only for their own instance', () => {
    const { gate } = setup();
    const operation = gate.begin('art');
    expect(gate.hasOperations('art')).toBe(true);
    expect(gate.hasOperations('other')).toBe(false);
    operation.release();
    expect(gate.hasOperations('art')).toBe(false);
  });

  it.each(['updated', 'removed', 'owner-changed', 'exit-failed'] as const)(
    'retires captured Host operations across Desktop handover: %s', async scenario => {
    const exit = deferred();
    const pipeDrain = deferred();
    const cancelMediaPreferences = vi.fn();
    const invalidatePlugin = vi.fn();
    const order: string[] = [];
    let revision: string | null = 'r1';
    let current = true;
    const warn = vi.fn();
    const marketInstalls = { clear: vi.fn(async () => {}) };
    const sandbox = {
      revokeStale: vi.fn(async () => {
        order.push('sandbox.revokeStale');
      }),
    };
    const taskOrigins = { reset: vi.fn<(enabled: boolean) => void>() };
    const resumeHeldDeliveries = vi.fn();
    const invalidateReporting = vi.fn();
    const changeChecks = { dispose: vi.fn(() => { order.push('changeChecks.dispose'); }), cancelFor: vi.fn() };
    const deviceSync = { refresh: vi.fn(), invalidate: vi.fn() };
    const pluginPipe = {
      pause: vi.fn(() => {
        order.push('pluginPipe.pause');
      }),
      drain: vi.fn(async (id?: string, timeoutMs?: number) => {
        expect(id).toBeUndefined();
        expect(timeoutMs).toBe(3_000);
        order.push('pluginPipe.drain:start');
        await pipeDrain.promise;
        order.push('pluginPipe.drain:done');
        return true;
      }),
    };
    const initializeCallStore = vi.fn();
    const fixture = createGhostProductionCallbacks<{
      retirement: PluginRetirement;
      resumeListeners: Set<() => void>;
      pauseForDesktop(reason: string): void;
      resumeAfterDesktop(): Promise<boolean>;
    }>({
      source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
      variables: ['retirement', 'pausedReason', 'resumeListeners'], functions: ['pauseForDesktop', 'resumeAfterDesktop', 'cleanPausedPlugins',
        'initializeReceiptGeneration', 'captureReceiptWriter'],
      initialize: 'let desktopPause = null, restoring = null, delivery = new AbortController();',
    })({
      taskOrigins, PluginRetirement, current: () => current, closed: false, owner: 'owner', suspended: new Set(),
      getGhost: () => revision ? { ...ghost, approval: { state: 'approved', revision } } : undefined,
      initializeCallStore, getCurrentDbClientSnapshot: () => ({ userId: 'owner' }),
      canWritePluginProjection: () => true, isHostWritable: () => true,
      options: { ownerId: 'owner', invalidateFileConfirmations() {}, manager: {
        hasPendingMutationRecovery: () => false, listAsync: async () => [],
      } },
      runtime: { stop() {}, listStates: () => ({ anonymous: 'running' }) },
      node: { stopAndWait: async () => { await exit.promise; if (scenario === 'exit-failed') throw Error('exit failed'); } },
      known: new Map([['anonymous', 'r1']]), clearDeferredRestarts() {},
      download: { abortAll() {} }, library: { disposeGhost: async () => {} }, track: (p: Promise<unknown>) => p,
      agentRequests: hostAgentRequests(), pipeQueries: { cancelMediaPreferences, invalidatePlugin, resume: resumeHeldDeliveries },
      invocations: { invalidateReporting },
      log: { warn }, profileLeaseHeld: () => false, newDeliveryController: () => new AbortController(),
      releaseFailure: () => 'HOST_PROFILE_RELEASE_FAILED', reconcile: async () => {}, installationChanges: Promise.resolve(),
      flushDeferredUninstallCleanup: async () => {}, recoveryCleanupPushes: [], sweepRevokedUnread() {},
      startResident() {}, projectGhostRoster, publish() {}, refreshRuntimePluginDefaults() {}, marketInstalls,
      sandbox, pluginPipe, changeChecks, deviceSync,
    });
    const onResumed = vi.fn();
    fixture.resumeListeners.add(onResumed);
    const old = fixture.retirement.begin('anonymous');
    fixture.pauseForDesktop('held');
    expect(taskOrigins.reset.mock.calls).toEqual([[false]]);
    expect(invalidateReporting).toHaveBeenCalledTimes(1);
    expect(invalidateReporting).toHaveBeenCalledBefore(taskOrigins.reset);
    expect(marketInstalls.clear).toHaveBeenCalledTimes(1);
    expect(onResumed).not.toHaveBeenCalled();
    expect(pluginPipe.pause).toHaveBeenCalledTimes(1);
    expect(deviceSync.refresh).toHaveBeenCalledTimes(1);
    expect(pluginPipe.pause.mock.invocationCallOrder[0]).toBeLessThan(deviceSync.refresh.mock.invocationCallOrder[0]!);
    expect(sandbox.revokeStale).toHaveBeenCalledTimes(1);
    revision = scenario === 'removed' ? null : 'r2';
    current = scenario !== 'owner-changed';
    expect(old.current()).toBe(false);
    expect(fixture.retirement.admit('anonymous')).not.toBeNull();
    let resumeSettled = false;
    const resume = fixture.resumeAfterDesktop().then(value => {
      resumeSettled = true;
      return value;
    });
    exit.resolve();
    await Promise.resolve();
    expect(old.generationCurrent()).toBe(false);
    old.release();
    await vi.waitFor(() => expect(pluginPipe.drain).toHaveBeenCalledWith(undefined, 3_000));
    expect(cancelMediaPreferences).toHaveBeenCalledWith('anonymous');
    expect(changeChecks.cancelFor).toHaveBeenCalledWith('anonymous');
    if (scenario !== 'owner-changed') {
      expect(resumeSettled).toBe(false);
    }
    pipeDrain.resolve();
    const resumed = scenario === 'updated' || scenario === 'removed';
    expect(await resume).toBe(resumed);
    expect(taskOrigins.reset.mock.calls).toEqual(resumed ? [[false], [true]] : [[false]]);
    expect(onResumed).toHaveBeenCalledTimes(resumed ? 1 : 0);
    expect(initializeCallStore).toHaveBeenCalledTimes(resumed ? 1 : 0);
    if (resumed) {
      expect(initializeCallStore).toHaveBeenCalledBefore(onResumed);
      expect(initializeCallStore.mock.calls[0]![1].aborted).toBe(false);
    }
    expect(invalidateReporting).toHaveBeenCalledTimes(1);
    expect(invalidatePlugin).toHaveBeenCalledExactlyOnceWith('anonymous');
    expect(resumeHeldDeliveries).toHaveBeenCalledTimes(resumed ? 1 : 0);
    if (resumed) expect(resumeHeldDeliveries).toHaveBeenCalledBefore(onResumed);
    expect(deviceSync.refresh).toHaveBeenCalledTimes(resumed ? 2 : 1);
    expect(deviceSync.invalidate).not.toHaveBeenCalled();
    expect(changeChecks.dispose).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['changeChecks.dispose', 'pluginPipe.pause', 'sandbox.revokeStale', 'pluginPipe.drain:start', 'pluginPipe.drain:done']);
    if (scenario === 'exit-failed') {
      expect(warn).toHaveBeenCalledWith('paused plugin cleanup failed', expect.objectContaining({ id: 'anonymous', kind: 'node' }));
      expect(warn).not.toHaveBeenCalledWith('paused plugin cleanup failed', expect.objectContaining({ kind: 'sandbox' }));
    } else {
      expect(warn.mock.calls.filter(([message]) => message !== 'plugin lifecycle admission rejected')).toEqual([]);
    }
    if (scenario === 'updated') {
      const next = fixture.retirement.begin('anonymous');
      expect(next.current()).toBe(true); next.release();
    } else {
      expect(fixture.retirement.admit('anonymous')).not.toBeNull();
    }
    expect(old.generationCurrent()).toBe(false);
  });

  it('refuses Desktop handover resume when pluginPipe.drain times out during pause cleanup', async () => {
    const warn = vi.fn();
    const invalidatePlugin = vi.fn();
    const sandbox = { revokeStale: vi.fn(async () => {}) };
    const taskOrigins = { reset: vi.fn<(enabled: boolean) => void>() };
    const resumeHeldDeliveries = vi.fn();
    const invalidateReporting = vi.fn();
    const pluginPipe = {
      pause: vi.fn(),
      drain: vi.fn(async () => false),
    };
    const changeChecks = { dispose: vi.fn(), cancelFor: vi.fn() };
    const deviceSync = { refresh: vi.fn(), invalidate: vi.fn() };
    const initializeCallStore = vi.fn();
    const fixture = createGhostProductionCallbacks<{
      retirement: PluginRetirement;
      resumeListeners: Set<() => void>;
      pauseForDesktop(reason: string): void;
      resumeAfterDesktop(): Promise<boolean>;
    }>({
      source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
      variables: ['retirement', 'pausedReason', 'resumeListeners'], functions: ['pauseForDesktop', 'resumeAfterDesktop', 'cleanPausedPlugins',
        'initializeReceiptGeneration', 'captureReceiptWriter'],
      initialize: 'let desktopPause = null, restoring = null, delivery = new AbortController();',
    })({
      taskOrigins, PluginRetirement, current: () => true, closed: false, owner: 'owner', suspended: new Set(),
      getGhost: () => ({ ...ghost, approval: { state: 'approved', revision: 'r2' } }),
      initializeCallStore, getCurrentDbClientSnapshot: () => ({ userId: 'owner' }),
      canWritePluginProjection: () => true, isHostWritable: () => true,
      options: { ownerId: 'owner', invalidateFileConfirmations() {}, manager: {
        hasPendingMutationRecovery: () => false, listAsync: async () => [],
      } },
      runtime: { stop() {}, listStates: () => ({ anonymous: 'running' }) },
      node: { stopAndWait: async () => {} },
      known: new Map([['anonymous', 'r1']]), clearDeferredRestarts() {},
      download: { abortAll() {} }, library: { disposeGhost: async () => {} }, track: (p: Promise<unknown>) => p,
      agentRequests: hostAgentRequests(), pipeQueries: { cancelMediaPreferences: vi.fn(), invalidatePlugin, resume: resumeHeldDeliveries },
      invocations: { invalidateReporting },
      log: { warn }, profileLeaseHeld: () => false, newDeliveryController: () => new AbortController(),
      releaseFailure: () => 'HOST_PROFILE_RELEASE_FAILED', reconcile: async () => {}, installationChanges: Promise.resolve(),
      flushDeferredUninstallCleanup: async () => {}, recoveryCleanupPushes: [], sweepRevokedUnread() {},
      startResident() {}, projectGhostRoster, publish() {}, refreshRuntimePluginDefaults() {},
      marketInstalls: { clear: vi.fn(async () => {}) },
      sandbox, pluginPipe, changeChecks, deviceSync,
    });
    const onResumed = vi.fn();
    fixture.resumeListeners.add(onResumed);
    const old = fixture.retirement.begin('anonymous');
    old.release();
    fixture.pauseForDesktop('held');
    expect(taskOrigins.reset.mock.calls).toEqual([[false]]);
    expect(invalidateReporting).toHaveBeenCalledTimes(1);
    expect(invalidateReporting).toHaveBeenCalledBefore(taskOrigins.reset);
    expect(await fixture.resumeAfterDesktop()).toBe(false);
    expect(initializeCallStore).not.toHaveBeenCalled();
    expect(taskOrigins.reset.mock.calls).toEqual([[false]]);
    expect(onResumed).not.toHaveBeenCalled();
    expect(invalidatePlugin).toHaveBeenCalledExactlyOnceWith('anonymous');
    expect(resumeHeldDeliveries).not.toHaveBeenCalled();
    expect(pluginPipe.pause).toHaveBeenCalledTimes(1);
    expect(deviceSync.refresh).toHaveBeenCalledTimes(1);
    expect(changeChecks.dispose).toHaveBeenCalledTimes(1);
    expect(changeChecks.dispose.mock.invocationCallOrder[0]).toBeLessThan(pluginPipe.pause.mock.invocationCallOrder[0]!);
    expect(sandbox.revokeStale).toHaveBeenCalledTimes(2);
    expect(pluginPipe.drain).toHaveBeenNthCalledWith(1, undefined, 3_000);
    expect(pluginPipe.drain).toHaveBeenNthCalledWith(2, undefined, 3_000);
    expect(warn).toHaveBeenCalledWith('paused plugin cleanup failed', expect.objectContaining({
      id: 'sandbox', kind: 'sandbox', error: 'PLUGIN_PIPE_DRAIN_TIMEOUT',
    }));
    expect(fixture.retirement.admit('anonymous')).not.toBeNull();
    expect(old.generationCurrent()).toBe(false);
  });

  it('keeps Host suspended installations unavailable after draining until commit or rollback', async () => {
    const suspended = new Set<string>();
    let revision = 'r1';
    const pipeDrain = deferred();
    const cancelMediaPreferences = vi.fn();
    const invalidatePlugin = vi.fn();
    const cancelChangeChecks = vi.fn();
    const order: string[] = [];
    const sandbox = {
      revokeStale: vi.fn(async () => {
        order.push('sandbox.revokeStale');
      }),
    };
    const pluginPipe = {
      drain: vi.fn(async (id?: string) => {
        expect(id).toBe('anonymous');
        order.push('pluginPipe.drain:start');
        await pipeDrain.promise;
        order.push('pluginPipe.drain:done');
        return true;
      }),
    };
    const deviceSync = { refresh: vi.fn(), invalidate: vi.fn() };
    const currentGhost = () => ({ ...ghost, enabled: !suspended.has('anonymous'), approval: { state: 'approved', revision } });
    const fixture = createGhostProductionCallbacks<{
      retirement: PluginRetirement;
      activeControlChecks: Set<{ key: string }>;
      stopInstallation(id: string): Promise<void>;
    }>({
      source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
      variables: ['retirement', 'activeControlChecks'], functions: ['stopInstallation'],
    })({
      PluginRetirement, suspended, owner: 'owner', current: () => true, getGhost: currentGhost, pausedReason: () => undefined,
      options: { invalidateFileConfirmations() {}, manager: { list: () => [ghost] } },
      runtime: { stop() {} }, node: { stopAndWait: async () => {} },
      taskPlugins: { dropGhost() {} }, network: { disposeGhost() {} },
      browserExtensions: { reconcile() {} }, reconcilePluginHarnesses() {},
      library: { disposeGhost: async () => {} }, sandbox, pluginPipe, deviceSync,
      cardDelivery: hostCardDelivery(), agentRequests: hostAgentRequests(), pipeQueries: { cancelMediaPreferences, invalidatePlugin },
      changeChecks: { cancelFor: cancelChangeChecks },
      log: { warn() {} },
    });
    const old = fixture.retirement.begin('anonymous'); old.release();
    const unrelated = { key: 'other' };
    fixture.activeControlChecks.add({ key: 'anonymous' }).add(unrelated).add({ key: 'anonymous' });
    let stopSettled = false;
    const stop = fixture.stopInstallation('anonymous').then(() => { stopSettled = true; });
    await vi.waitFor(() => expect(pluginPipe.drain).toHaveBeenCalledWith('anonymous'));
    expect([...fixture.activeControlChecks]).toEqual([unrelated]);
    expect(deviceSync.invalidate).toHaveBeenCalledExactlyOnceWith('anonymous');
    expect(deviceSync.invalidate.mock.invocationCallOrder[0]).toBeLessThan(sandbox.revokeStale.mock.invocationCallOrder[0]!);
    expect(deviceSync.refresh).not.toHaveBeenCalled();
    expect(cancelMediaPreferences).toHaveBeenCalledWith('anonymous');
    expect(cancelMediaPreferences).toHaveBeenCalledBefore(pluginPipe.drain);
    expect(invalidatePlugin).toHaveBeenCalledExactlyOnceWith('anonymous');
    expect(invalidatePlugin).toHaveBeenCalledBefore(pluginPipe.drain);
    expect(cancelChangeChecks).toHaveBeenCalledWith('anonymous');
    expect(cancelChangeChecks).toHaveBeenCalledBefore(pluginPipe.drain);
    expect(stopSettled).toBe(false);
    expect(sandbox.revokeStale).toHaveBeenCalledTimes(1);
    expect(fixture.retirement.admit('anonymous')).not.toBeNull();
    expect(() => fixture.retirement.begin('anonymous')).toThrow(PluginLifecycleInvalidated);
    pipeDrain.resolve();
    await stop;
    expect(order).toEqual(['sandbox.revokeStale', 'pluginPipe.drain:start', 'pluginPipe.drain:done']);
    expect(fixture.retirement.admit('anonymous')).not.toBeNull();
    expect(() => fixture.retirement.begin('anonymous')).toThrow(PluginLifecycleInvalidated);
    revision = 'r2'; suspended.delete('anonymous');
    const next = fixture.retirement.begin('anonymous');
    expect(next.current()).toBe(true); next.release();
    expect(old.generationCurrent()).toBe(false);
  });

  it.each(['updated', 'removed', 'disabled'] as const)('withdraws Host task requests before the plugin process stops: %s', async scenario => {
    const invalidatePlugin = vi.fn();
    const stopAndWait = vi.fn(async () => {});
    const persist = vi.fn(async () => ({}));
    const fixture = createGhostProductionCallbacks<{
      retirement: PluginRetirement;
      activeControlChecks: Set<{ key: string }>;
      stopInstallation(id: string, reason?: 'plugin-update'): Promise<void>;
      setEnabled(id: string, enabled: boolean): Promise<unknown>;
    }>({
      source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
      variables: ['retirement', 'activeControlChecks'],
      functions: ['stopInstallation', 'setEnabled', 'captureManagementMutation', 'scheduleInstallationChange', 'restoreAfterRejectedChange'],
      initialize: 'let installationStops = 0, installationChangesInFlight = 0, installationChanges = Promise.resolve(); const delivery = new AbortController();',
    })({
      PluginRetirement, setPluginEnabled, suspended: new Set(), owner: 'owner', current: () => true, getGhost: () => ghost, findGhost: () => ghost,
      pausedReason: () => undefined, assertPluginAvailable() {}, pauseForHeldLease() {}, canWritePluginProjection: () => false,
      reconcile: async () => {}, mutation: { acquire: () => () => {} },
      options: { invalidateFileConfirmations() {}, manager: { list: () => [ghost], setEnabled: persist } },
      runtime: { stop() {}, resetFuse() {} }, node: { stopAndWait },
      taskPlugins: { dropGhost() {} }, network: { disposeGhost() {} },
      browserExtensions: { reconcile() {} }, reconcilePluginHarnesses() {},
      library: { disposeGhost: async () => {} }, sandbox: { revokeStale: async () => {} }, pluginPipe: { drain: async () => true },
      deviceSync: { refresh() {}, invalidate() {} },
      cardDelivery: hostCardDelivery(), agentRequests: hostAgentRequests(), pipeQueries: { cancelMediaPreferences() {}, invalidatePlugin },
      changeChecks: { cancelFor: vi.fn() },
      log: { warn() {} },
    });
    fixture.retirement.begin('anonymous').release();
    const unrelatedControlCheck = { key: 'other' };
    fixture.activeControlChecks.add({ key: 'anonymous' }).add(unrelatedControlCheck).add({ key: 'anonymous' });
    if (scenario === 'disabled') await fixture.setEnabled('anonymous', false);
    else await fixture.stopInstallation('anonymous', scenario === 'updated' ? 'plugin-update' : undefined);
    expect([...fixture.activeControlChecks]).toEqual([unrelatedControlCheck]);
    expect(invalidatePlugin).toHaveBeenCalledExactlyOnceWith('anonymous');
    expect(invalidatePlugin).toHaveBeenCalledBefore(stopAndWait);
    expect(persist).toHaveBeenCalledTimes(scenario === 'disabled' ? 1 : 0);
  });

  it.each(['account switch', 'late single stop'] as const)('withdraws Host task requests of the previous owner only at the account boundary: %s', async scenario => {
    let current = true;
    const invalidatePlugin = vi.fn();
    const fixture = createGhostProductionCallbacks<{ retirement: PluginRetirement; stopGithubSetupOnOwnerChange(): void }>({
      source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
      variables: ['retirement', 'stopGithubSetupOnOwnerChange'], functions: [],
    })({
      PluginRetirement, suspended: new Set(), owner: 'owner', current: () => current, getGhost: () => ghost, pausedReason: () => undefined,
      options: { invalidateFileConfirmations() {} }, runtime: { stop() {} }, node: { stopAndWait: async () => {} },
      onAppSessionInvalidated: (run: () => void) => run, changeChecks: { dispose() {}, cancelFor: vi.fn() }, track: (p: Promise<unknown>) => p,
      marketInstalls: { clear: async () => {} }, githubSetup: { cancel: async () => {} },
      agentRequests: hostAgentRequests(), pipeQueries: { cancelMediaPreferences() {}, invalidatePlugin }, log: { warn() {} },
    });
    fixture.retirement.begin('anonymous').release();
    current = false;
    if (scenario === 'late single stop') {
      await expect(fixture.retirement.retire('anonymous')).rejects.toThrow(PluginLifecycleInvalidated);
      expect(invalidatePlugin).not.toHaveBeenCalled();
      return;
    }
    fixture.stopGithubSetupOnOwnerChange();
    expect(invalidatePlugin).toHaveBeenCalledExactlyOnceWith('anonymous');
    await fixture.retirement.retireAllForAccountBoundary();
    expect(invalidatePlugin).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('holds admission across retirement and receipt replacement (existing run: %s)', async existing => {
    const f = setup();
    const old = existing ? f.gate.begin('A') : undefined;
    old?.release();
    const release = f.gate.holdAdmission('A');
    const nested = f.gate.holdAdmission('A');
    expect(f.gate.admit('B')).toBeNull();
    await f.gate.retire('A');
    expect(f.gate.admit('A')).not.toBeNull();
    expect(() => f.gate.begin('A')).toThrow(PluginLifecycleInvalidated);
    f.revision('r2'); release(); release();
    expect(f.gate.admit('A')).not.toBeNull();
    nested();
    const next = f.gate.begin('A');
    expect(next.current()).toBe(true); next.release();
    expect(old?.generationCurrent() ?? false).toBe(false);
  });

  it.each(['confirm', 'form', 'host-tool'] as const)('accepts a fresh %s after successful retirement without a runtime startup', async kind => {
    const f = setup();
    const old = f.gate.begin('anonymous');
    old.release();
    await f.gate.retire('anonymous');
    f.revision('r2');
    const getGhost = (): InstalledGhost => ({ ...ghost, manifest: { ...ghost.manifest, form: true } });
    const beginOperation = (id: string) => f.gate.begin(id);
    if (kind === 'confirm') {
      const slot = new GhostConfirmSlot({ getGhost, beginOperation, showConfirm: async () => true });
      expect(await slot.handleRequest('anonymous', { body: 'New action' })).toEqual({ ok: true, confirmed: true });
    } else if (kind === 'form') {
      const slot = new GhostFormSlot({ getGhost, beginOperation, hasFocusedWindow: () => true,
        showForm: async () => ({ outcome: 'cancel' }) });
      expect(await slot.handleRequest('anonymous', { title: 'New action',
        fields: [{ key: 'name', type: 'text', label: 'Name' }] })).toEqual({ ok: true, outcome: 'cancel' });
    } else {
      await expect(f.gate.run('anonymous', () => true, async current => current())).resolves.toBe(true);
    }
    expect(old.current()).toBe(false);
    expect(old.generationCurrent()).toBe(false);
  });

  it('rejects missing identity and stale callers after retirement and preserves the new generation', async () => {
    let identity: { owner: string; revision: string } | null = { owner: 'A', revision: 'r1' };
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => identity, invalidate() {}, revoke: async () => {} });
    const old = gate.begin('A'); old.release();
    await gate.retire('A');
    identity = null;
    expect(() => gate.begin('A')).toThrow(PluginLifecycleInvalidated);
    identity = { owner: 'B', revision: 'r2' };
    const work = vi.fn(async () => true);
    await expect(gate.run('A', old.generationCurrent, work)).rejects.toThrow(PluginLifecycleInvalidated);
    expect(work).not.toHaveBeenCalled();
    const next = gate.begin('A');
    old.release();
    expect(old.generationCurrent()).toBe(false);
    expect(next.current()).toBe(true);
    identity = { owner: 'A', revision: 'r1' };
    expect(() => gate.begin('A')).toThrow(PluginLifecycleInvalidated);
    expect(next.current()).toBe(false); next.release();
  });

  it('seals admission synchronously, waits for accepted writes and process exit, then permits a new revision', async () => {
    const exit = deferred(), f = setup(() => exit.promise);
    expect(f.gate.admit('anonymous')).toBeNull();
    const write = f.gate.begin('anonymous');
    const done = f.gate.retire('anonymous');
    expect(f.gate.retire('anonymous')).toBe(done);
    expect(write.current()).toBe(false);
    expect(f.gate.admit('anonymous')).not.toBeNull();
    expect(() => f.gate.begin('anonymous')).toThrow(PluginLifecycleInvalidated);
    write.release(); write.release();
    exit.resolve(); await done;
    f.revision('r2');
    expect(f.gate.admit('anonymous')).toBeNull();
    expect(write.generationCurrent()).toBe(false);
  });

  it('drains captured runs during account teardown while refusing stale work and new admission', async () => {
    const exit = deferred();
    let owner: string | null = 'old';
    const invalidate = vi.fn();
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => owner ? { owner, revision: 'r1' } : null,
      scopeOwner: () => owner, invalidate, revoke: () => exit.promise });
    gate.admit('A'); const old = gate.begin('A');
    owner = null;
    const closing = gate.retireAllForAccountBoundary();
    expect(invalidate).toHaveBeenCalledWith('A');
    expect(old.current()).toBe(false);
    owner = 'new'; expect(gate.admit('A')).not.toBeNull();
    exit.resolve(); await Promise.resolve();
    expect(gate.admit('A')).not.toBeNull();
    old.release(); await closing;
    expect(gate.admit('A')).toBeNull();
    owner = 'old'; expect(() => gate.begin('A')).toThrow(PluginLifecycleInvalidated);
  });

  it('joins an in-progress ordinary retirement at teardown without reviving unknown outcomes', async () => {
    let owner: string | null = 'old';
    const exit = deferred();
    let revision = 'r1';
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => owner ? { owner, revision } : null,
      scopeOwner: () => owner, invalidate() {}, revoke: () => exit.promise });
    gate.admit('A');
    revision = 'r2';
    const ordinary = gate.retire('A');
    await Promise.resolve();
    owner = null;
    const boundary = gate.retireAllForAccountBoundary();
    exit.resolve(); await ordinary; await boundary;
    const failed = setup(async () => { throw Error('failed'); }); failed.gate.admit('B');
    await expect(failed.gate.retire('B')).rejects.toThrow('failed');
    await expect(failed.gate.retireAllForAccountBoundary()).rejects.toThrow('PLUGIN_ACCOUNT_RETIREMENT_FAILED');
    expect(failed.gate.admit('B')).not.toBeNull();
  });

  it('account teardown waits for every run even when one revoke fails', async () => {
    const writeDone = deferred();
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'A', revision: 'r1' }), invalidate() {},
      revoke: async id => { if (id === 'A') throw Error('exit failed'); await writeDone.promise; } });
    gate.admit('A'); gate.admit('B');
    let settled = false;
    const closing = gate.retireAllForAccountBoundary().finally(() => { settled = true; });
    const rejected = expect(closing).rejects.toThrow('PLUGIN_ACCOUNT_RETIREMENT_FAILED');
    await Promise.resolve(); await Promise.resolve(); expect(settled).toBe(false);
    writeDone.resolve(); await rejected;
    expect(gate.admit('A')).not.toBeNull();
    expect(gate.admit('B')).toBeNull();
  });

  it('keeps other instances live and rejects work after account replacement', async () => {
    const f = setup(); f.gate.admit('A'); f.gate.admit('B');
    const b = f.gate.begin('B'); await f.gate.retire('A');
    expect(b.current()).toBe(true); b.release();
    f.owner('account-B');
    expect(f.gate.admit('A')).toBeNull();
  });

  it.each(['owner', 'revision'] as const)('fails closed when %s changes while draining', async change => {
    const exit = deferred(), f = setup(() => exit.promise);
    f.gate.admit('A'); const done = f.gate.retire('A'); const rejected = expect(done).rejects.toThrow(PluginLifecycleInvalidated);
    f[change]('changed'); exit.resolve(); await rejected;
    expect(f.gate.admit('A')).not.toBeNull();
    expect(() => f.gate.begin('A')).toThrow(PluginLifecycleInvalidated);
  });

  it('timeout stays unknown after a late exit and cannot reopen a generation', async () => {
    vi.useFakeTimers();
    const exit = deferred(), f = setup(() => exit.promise); f.gate.admit('A');
    const done = f.gate.retire('A'); const rejected = expect(done).rejects.toThrow('PLUGIN_RETIREMENT_TIMEOUT');
    await vi.advanceTimersByTimeAsync(100); await rejected;
    exit.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(f.gate.admit('A')).not.toBeNull();
    expect(() => f.gate.begin('A')).toThrow(PluginLifecycleInvalidated);
  });

  it('blocks a new account while the previous account still owns an undrained operation', async () => {
    const f = setup(); f.gate.admit('A');
    const write = f.gate.begin('A');
    const done = f.gate.retire('A');
    const rejected = expect(done).rejects.toThrow(PluginLifecycleInvalidated);
    f.owner('another');
    expect(f.gate.admit('A')).not.toBeNull();
    write.release(); await rejected;
    expect(f.gate.admit('A')).not.toBeNull();
  });


  it('seals a generation before a failing installation read and never resumes it when the store recovers', async () => {
    let unreadable = false;
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => {
      if (unreadable) throw Error('receipt unreadable');
      return { owner: 'A', revision: 'r1' };
    }, invalidate() {}, revoke: async () => {} });
    gate.admit('A'); const old = gate.begin('A'); unreadable = true;
    await expect(gate.retire('A')).rejects.toThrow('receipt unreadable');
    unreadable = false;
    expect(old.current()).toBe(false); old.release();
    expect(gate.admit('A')).not.toBeNull();
  });

  it('propagates revocation failure and blocks subsequent admission', async () => {
    const f = setup(async () => { throw new Error('exit failed'); }); f.gate.admit('A');
    await expect(f.gate.retire('A')).rejects.toThrow('exit failed');
    expect(f.gate.admit('A')).not.toBeNull();
    expect(() => f.gate.begin('A')).toThrow(PluginLifecycleInvalidated);
  });

  it('tracks an accepted host operation until its result settles and rejects stale continuation', async () => {
    const work = deferred(), f = setup(); f.gate.admit('A');
    let valid!: () => boolean;
    const call = f.gate.run('A', () => true, async current => { valid = current; await work.promise; return 'old'; });
    const rejected = expect(call).rejects.toThrow(PluginLifecycleInvalidated);
    const done = f.gate.retire('A');
    expect(valid()).toBe(false); expect(f.gate.admit('A')).not.toBeNull();
    work.resolve(); await rejected; await done;
  });

  it('uses the real runtime and confirmation slot without turning invalidation into user decline', async () => {
    let requestId = ''; const dismiss = vi.fn();
    const bridge = new GhostConfirmDialogBridge({ sendToWindow: payload => {
      requestId = payload.requestId; return { windowId: 7, dismiss };
    } });
    const destroy = vi.fn();
    const runtime = new GhostRuntime({ adapter: { create: () => ({ load: async () => {}, destroy, crashForTest() {}, onGone() {} }) } });
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'A', revision: 'r1' }),
      invalidate: id => bridge.invalidate(id), revoke: async id => { runtime.stop(id); } });
    gate.admit('anonymous'); await runtime.spawn(ghost);
    const slot = new GhostConfirmSlot({ getGhost: () => ghost, beginOperation: id => gate.begin(id),
      showConfirm: params => bridge.request(params) });
    const pending = slot.handleRequest('anonymous', { body: 'Anonymous action?' });
    await gate.retire('anonymous');
    expect(await pending).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' });
    expect(dismiss).toHaveBeenCalledWith(requestId);
    expect(bridge.resolve(requestId, true, 7)).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('rejects a late already-delivered approval before exposing it to the old caller', async () => {
    const answer = deferred(), f = setup(); f.gate.admit('anonymous');
    const slot = new GhostConfirmSlot({ getGhost: () => ghost, beginOperation: id => f.gate.begin(id),
      showConfirm: async () => { await answer.promise; return true; } });
    const pending = slot.handleRequest('anonymous', { body: 'Anonymous action?' });
    const done = f.gate.retire('anonymous'); answer.resolve();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' }); await done;
  });

  it('form invalidation is scoped, dismisses and rejects rather than returning cancel', async () => {
    const ids: string[] = [], dismiss = vi.fn();
    const bridge = new GhostFormDialogBridge({ deliver: payload => { ids.push(payload.requestId); return { windowId: 7, dismiss, onClosed: () => () => {} }; } });
    const a = bridge.request({ ghostId: 'A', ghostName: 'A', spec: { title: 'Test', fields: [] } as never });
    const b = bridge.request({ ghostId: 'B', ghostName: 'B', spec: { title: 'Test', fields: [] } as never });
    const rejected = expect(a).rejects.toThrow(PluginLifecycleInvalidated); bridge.invalidate('A'); await rejected;
    expect(bridge.resolve(7, ids[0]!, { outcome: 'submit', values: {} })).toBe(false);
    expect(bridge.pendingCount).toBe(1); bridge.resolve(7, ids[1]!, { outcome: 'cancel' });
    expect(await b).toEqual({ outcome: 'cancel' });
  });
});
