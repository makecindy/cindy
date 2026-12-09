import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginLegacyMaintenance, legacyMaintenanceStartupTarget } from '../pluginLegacyMaintenance.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { GhostConfirmSlot } from '../confirmSlot.js';
import { GhostConfirmDialogBridge } from '../ghostConfirmDialogBridge.js';
import { GhostManager } from '../GhostManager.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-maintenance-')); roots.push(root);
  const context = { directory: path.join(root, 'host-private'), owner: 'account-A', revision: 'installed-r1' };
  let boot: string | null = 'os-boot-A';
  const deps = { context: () => context, osBoot: () => boot };
  return { root, context, deps, store: new PluginLegacyMaintenance(deps), boot: (value: string | null) => { boot = value; } };
}

it('holds the selected instance on the first maintenance launch before any historical record exists', () => {
  const f = fixture();
  const target = legacyMaintenanceStartupTarget(['Cindy', '--plugin-legacy-maintenance=_root__anonymous']);
  const store = new PluginLegacyMaintenance({ ...f.deps, startupTarget: target });
  expect(store.read('_root__anonymous')).toMatchObject({ state: 'unprepared', admissionBlocked: true, errorCode: 'MAINTENANCE_STARTUP_HOLD' });
  expect(store.blocked('_root__another')).toBeNull();
  expect(fs.existsSync(f.context.directory)).toBe(false);
  expect(() => legacyMaintenanceStartupTarget(['--plugin-legacy-maintenance=../escape'])).toThrow('INVALID');
  expect(() => legacyMaintenanceStartupTarget(['--plugin-legacy-maintenance=a', '--plugin-legacy-maintenance=b'])).toThrow('INVALID');
});

it('does not mutate queries or claim first-adoption evidence; same-OS process restart cannot release', () => {
  const f = fixture();
  expect(f.store.read('sample')).toMatchObject({ state: 'unprepared', historicalOutcome: 'unknown', admissionBlocked: false });
  expect(fs.existsSync(f.context.directory)).toBe(false);
  const prepared = f.store.prepare('sample');
  const file = path.join(f.context.directory, fs.readdirSync(f.context.directory)[0]!);
  const bytes = fs.readFileSync(file);
  const second = new PluginLegacyMaintenance(f.deps);
  expect(second.read('sample')).toEqual(prepared);
  const write = vi.spyOn(fs, 'writeFileSync');
  expect(second.prepare('sample')).toEqual(prepared);
  expect(write).not.toHaveBeenCalled();
  write.mockRestore();
  expect(fs.readFileSync(file)).toEqual(bytes);
  f.context.revision = 'installed-r2';
  expect(() => second.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r2')).toThrow('NOT_FENCED');
  expect(second.blocked('sample')).toBeTruthy();
});

it('allows only an explicitly selected installed replacement after an OS boundary, never old permission', () => {
  const f = fixture(); const prepared = f.store.prepare('sample');
  f.boot('os-boot-B');
  expect(f.store.read('sample')).toMatchObject({ state: 'execution-fenced', admissionBlocked: true, historicalOutcome: 'unknown' });
  expect(() => f.store.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r1')).toThrow('IDENTITY_MISMATCH');
  f.context.revision = 'installed-r2';
  expect(() => f.store.releaseReplacement('sample', 'forged', 'installed-r2')).toThrow('IDENTITY_MISMATCH');
  expect(() => f.store.releaseReplacement('sample', prepared.maintenanceId!, 'uninstalled')).toThrow('IDENTITY_MISMATCH');
  expect(f.store.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r2'))
    .toMatchObject({ state: 'replacement-enabled', historicalOutcome: 'unknown', admissionBlocked: false });
  f.context.revision = 'installed-r1';
  expect(f.store.blocked('sample')).toBeTruthy();
  f.context.revision = 'installed-r2'; f.boot('os-boot-C');
  expect(new PluginLegacyMaintenance(f.deps).blocked('sample')).toBeNull();
  f.boot(null);
  expect(f.store.read('sample')).toMatchObject({ state: 'unknown', admissionBlocked: true });
});

it('preserves the original quarantine through repeat preparation and three-boot rollback', () => {
  const f = fixture(); const prepared = f.store.prepare('sample');
  f.boot('os-boot-B'); f.context.revision = 'installed-r2';
  const second = new PluginLegacyMaintenance(f.deps);
  second.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r2');
  const file = path.join(f.context.directory, fs.readdirSync(f.context.directory)[0]!);
  const bytes = fs.readFileSync(file);
  let prepareError: unknown;
  try { second.prepare('sample'); } catch (error) { prepareError = error; }
  f.boot('os-boot-C'); f.context.revision = 'installed-r1';
  const third = new PluginLegacyMaintenance(f.deps);
  let releaseError: unknown;
  try { third.releaseReplacement('sample', third.read('sample').maintenanceId!, 'installed-r1'); }
  catch (error) { releaseError = error; }
  expect(third.read('sample')).toMatchObject({ admissionBlocked: true, preparedRevision: 'installed-r1', maintenanceId: prepared.maintenanceId });
  expect(prepareError).toEqual(Error('LEGACY_MAINTENANCE_ALREADY_RELEASED'));
  expect(releaseError).toEqual(Error('REPLACEMENT_IDENTITY_MISMATCH'));
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it.each(['owner', 'profile', 'corrupt', 'symlink'] as const)('rejects %s substitution without repairing or importing evidence', mode => {
  const f = fixture(); f.store.prepare('sample'); f.boot('os-boot-B');
  const file = path.join(f.context.directory, fs.readdirSync(f.context.directory)[0]!);
  if (mode === 'owner') f.context.owner = 'account-B';
  if (mode === 'profile') {
    const dir = path.join(f.root, 'different-profile'); fs.cpSync(f.context.directory, dir, { recursive: true }); f.context.directory = dir;
  }
  if (mode === 'corrupt') fs.writeFileSync(file, '{');
  if (mode === 'symlink') { fs.renameSync(file, file + '.moved'); fs.symlinkSync(file + '.moved', file); }
  expect(f.store.read('sample')).toMatchObject({ state: 'unknown', admissionBlocked: true, errorCode: 'MAINTENANCE_STORAGE_UNVERIFIED' });
});

it('fails closed on persistence error and blocks captured operations before cleanup or later await completion', () => {
  const f = fixture();
  const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: f.context.revision }),
    admissionBlocked: id => f.store.blocked(id), invalidate() {}, revoke: async () => {} });
  const op = gate.begin('sample');
  expect(op.current()).toBe(true);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Error('disk unavailable'); });
  expect(() => f.store.prepare('sample')).toThrow(); write.mockRestore();
  expect(op.current()).toBe(false);
  expect(() => gate.begin('sample')).toThrow('LIFECYCLE_INVALIDATED');
  expect(gate.admit('sample')).toBe('PLUGIN_LEGACY_EXECUTION_BLOCKED');
  expect(f.store.read('sample')).toMatchObject({ state: 'unknown', admissionBlocked: true });
  op.release();
});

const production = createGhostProductionCallbacks<{
  managePluginLegacyExecution(request: { action: string; instanceId: string; maintenanceId?: string; replacementRevision?: string }, current: () => Promise<void>): Promise<unknown>;
}>({ functions: ['managePluginLegacyExecution'] });

it('rejects released preparation before production cleanup and preserves the running replacement', async () => {
  const f = fixture(); const prepared = f.store.prepare('sample');
  f.boot('os-boot-B'); f.context.revision = 'installed-r2';
  const released = f.store.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r2');
  const file = path.join(f.context.directory, fs.readdirSync(f.context.directory)[0]!);
  const bytes = fs.readFileSync(file);
  const invalidate = vi.fn(), stop = vi.fn(), retire = vi.fn(), nodeStop = vi.fn();
  const action = production({ maintenanceOsBootReady: Promise.resolve(), isGhostInstanceId: () => true,
    requireGhostAvailableForActiveSession() {}, pluginLegacyMaintenance: f.store, pluginRetirement: { retire },
    getGhostGrantConfirmBridge: () => null, getGhostConfirmDialogBridge: () => ({ invalidate }), getGhostFormDialogBridge: () => ({ invalidate }),
    mobilePluginPages: { invalidateConfirmations: invalidate }, runtimeSingleton: { stop },
    nodeRuntimeBrokerSingleton: { stopAndWait: nodeStop }, log: { warn() {} },
  });
  const write = vi.spyOn(fs, 'writeFileSync');
  await expect(action.managePluginLegacyExecution({ action: 'prepare', instanceId: 'sample' }, async () => {}))
    .rejects.toThrow('LEGACY_MAINTENANCE_ALREADY_RELEASED');
  expect(write).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
  expect(retire).not.toHaveBeenCalled(); expect(nodeStop).not.toHaveBeenCalled();
  expect(f.store.read('sample')).toEqual(released);
  expect(fs.readFileSync(file)).toEqual(bytes);
});

it.each([
  ['owner', 'prepare'], ['revision', 'prepare'],
  ['owner', 'release-replacement'], ['revision', 'release-replacement'],
] as const)('rechecks %s during %s after boot readiness without overwriting quarantine', async (mode, operation) => {
  const f = fixture(); const prepared = f.store.prepare('sample');
  f.boot('os-boot-B'); f.context.revision = 'installed-r2';
  if (operation === 'prepare') f.store.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r2');
  const file = path.join(f.context.directory, fs.readdirSync(f.context.directory)[0]!);
  const bytes = fs.readFileSync(file);
  let ready!: () => void;
  const bootReady = new Promise<void>(resolve => { ready = resolve; });
  let entered!: () => void;
  const entry = new Promise<void>(resolve => { entered = resolve; });
  const action = production({ maintenanceOsBootReady: bootReady, isGhostInstanceId: () => true,
    requireGhostAvailableForActiveSession() {}, pluginLegacyMaintenance: f.store,
  });
  const current = async () => {
    if (f.context.owner !== 'account-A') throw Error('ACCOUNT_CHANGED');
    entered();
  };
  const pending = action.managePluginLegacyExecution({ action: operation, instanceId: 'sample',
    maintenanceId: prepared.maintenanceId!, replacementRevision: 'installed-r2' }, current);
  await entry;
  if (mode === 'owner') f.context.owner = 'account-B';
  else f.context.revision = 'installed-r3';
  ready();
  const error = mode === 'owner' ? 'ACCOUNT_CHANGED' : operation === 'prepare'
    ? 'LEGACY_MAINTENANCE_ALREADY_RELEASED' : 'REPLACEMENT_IDENTITY_MISMATCH';
  await expect(pending).rejects.toThrow(error);
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(f.store.read('sample').admissionBlocked).toBe(true);
  f.context.owner = 'account-A'; f.context.revision = 'installed-r1';
  expect(() => f.store.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r1')).toThrow('IDENTITY_MISMATCH');
});

it('keeps the original quarantine on a failed release write across coordinator restart', () => {
  const f = fixture(); const prepared = f.store.prepare('sample');
  const file = path.join(f.context.directory, fs.readdirSync(f.context.directory)[0]!);
  const bytes = fs.readFileSync(file);
  f.boot('os-boot-B'); f.context.revision = 'installed-r2';
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw Error('disk unavailable'); });
  expect(() => f.store.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r2')).toThrow('disk unavailable');
  write.mockRestore();
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(f.store.read('sample')).toMatchObject({ state: 'unknown', admissionBlocked: true });
  const restarted = new PluginLegacyMaintenance(f.deps);
  expect(restarted.read('sample')).toMatchObject({ state: 'execution-fenced', admissionBlocked: true, maintenanceId: prepared.maintenanceId });
  f.boot('os-boot-C'); f.context.revision = 'installed-r1';
  expect(() => restarted.releaseReplacement('sample', prepared.maintenanceId!, 'installed-r1')).toThrow('IDENTITY_MISMATCH');
  expect(restarted.read('sample').admissionBlocked).toBe(true);
});

it('normal per-instance disposal clears an untracked confirm as invalidated, not a user decline', async () => {
  let id = '';
  const bridge = new GhostConfirmDialogBridge({ sendToWindow: push => { id = push.requestId; return { windowId: 7 }; } });
  const pending = bridge.request({ ghostId: 'sample', ghostName: 'Anonymous', body: 'Anonymous',
    confirmText: null, cancelText: null, danger: false }).catch(error => error.message);
  const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: 'r1' }), invalidate() {}, revoke: async () => {} });
  const dispose = createGhostProductionCallbacks<{ disposePluginRuntimeHostServices(id: string): void }>({ functions: ['disposePluginRuntimeHostServices'] })({
    pluginRetirement: gate, getGhostGrantConfirmBridge: () => null, getGhostConfirmDialogBridge: () => bridge, getGhostFormDialogBridge: () => null,
    mobilePluginPages: null, networkSlotSingleton: null, fsSlotSingleton: null, liveScreenHostSingleton: null,
    getDesktopHostTerminalService: () => null, disposePluginHostTools() {}, log: { warn() {} },
  });
  dispose.disposePluginRuntimeHostServices('sample');
  expect(await pending).toBe('PLUGIN_LIFECYCLE_INVALIDATED');
  expect(bridge.resolve(id, true, 7)).toBe(false);
  expect(gate.read('sample').retirement).toBeNull();
});

it('runs the production maintenance action against real installation receipts and pending confirmation slots', async () => {
  const f = fixture();
  const manager = new GhostManager({ getRootDir: () => path.join(f.root, 'plugins') });
  try {
    const file = await writeTestCindyPackage(path.join(f.root, 'sample.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.122', id: 'anonymous', name: 'Anonymous', version: '1.0.0', entry: 'main.js',
      confirm: true, tools: [{ name: 'inspect', description: 'Anonymous' }],
    }, { 'main.js': 'void 0;' });
    const installed = await manager.install(file, { namespace: null });
    if (!('ghost' in installed)) throw Error(JSON.stringify(installed));
    const id = installedGhostStoragePart(installed.ghost);
    expect(installed.ghost.approval.state).toBe('approved');
    expect(manager.findInstalledInstance(id)?.enabled).toBe(true);
    const store = new PluginLegacyMaintenance({ osBoot: f.deps.osBoot, context: key => {
      const facts = manager.readInstalledInstanceTarget(key);
      const target = facts === undefined ? manager.findInstalledInstance(key) : facts;
      return target?.approval.state === 'approved' ? { ...f.context, revision: target.approval.revision } : null;
    } });
    let requestId = '';
    const bridge = new GhostConfirmDialogBridge({ sendToWindow: push => { requestId = push.requestId; return { windowId: 7 }; } });
    const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: 'r1' }),
      admissionBlocked: key => store.blocked(key), invalidate: key => bridge.invalidate(key), revoke: async () => {} });
    const slot = new GhostConfirmSlot({ getGhost: key => manager.findInstalledInstance(key) ?? null,
      beginOperation: key => gate.begin(key), showConfirm: params => bridge.request(params) });
    expect(store.read(id)).toMatchObject({ state: 'unprepared', admissionBlocked: false });
    const pending = slot.handleRequest(id, { body: 'Anonymous request' });
    expect(bridge.pendingCount).toBe(1);
    const stop = vi.fn(), nodeStop = vi.fn(async () => {});
    const action = production({ maintenanceOsBootReady: Promise.resolve(), isGhostInstanceId: () => true,
      requireGhostAvailableForActiveSession() {}, pluginLegacyMaintenance: store, pluginRetirement: gate,
      getGhostGrantConfirmBridge: () => null, getGhostConfirmDialogBridge: () => bridge, getGhostFormDialogBridge: () => null, mobilePluginPages: null,
      runtimeSingleton: { stop }, nodeRuntimeBrokerSingleton: { stopAndWait: nodeStop }, log: { warn() {} },
    });
    const current = vi.fn(async () => {});
    expect(await action.managePluginLegacyExecution({ action: 'prepare', instanceId: id }, current))
      .toMatchObject({ ok: true, cleanup: 'complete', legacyExecution: { state: 'awaiting-os-restart' } });
    expect(await pending).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' });
    expect(bridge.resolve(requestId, true, 7)).toBe(false);
    expect(gate.admit(id)).toBe('PLUGIN_LEGACY_EXECUTION_BLOCKED');
    expect(stop).toHaveBeenCalledOnce(); expect(nodeStop).toHaveBeenCalledOnce();
    await action.managePluginLegacyExecution({ action: 'inspect', instanceId: id }, current);
    expect(stop).toHaveBeenCalledOnce();
  } finally { manager.disposeNotificationIndex(); }
});

it('invalidates untracked confirmations without inventing a Run and retains quarantine after cleanup failure', async () => {
  const f = fixture();
  const bridge = new GhostConfirmDialogBridge({ sendToWindow: () => ({ windowId: 7 }) });
  const pending = bridge.request({ ghostId: 'sample', ghostName: 'Anonymous', body: 'Anonymous',
    confirmText: null, cancelText: null, danger: false }).catch(error => error.message);
  const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: 'r1' }),
    admissionBlocked: id => f.store.blocked(id), invalidate() {}, revoke: async () => {} });
  const action = production({ maintenanceOsBootReady: Promise.resolve(), isGhostInstanceId: () => true,
    requireGhostAvailableForActiveSession() {}, pluginLegacyMaintenance: f.store, pluginRetirement: gate,
    getGhostGrantConfirmBridge: () => null, getGhostConfirmDialogBridge: () => bridge, getGhostFormDialogBridge: () => null, mobilePluginPages: null,
    runtimeSingleton: { stop() {} }, nodeRuntimeBrokerSingleton: { stopAndWait: async () => { throw Error('timeout'); } },
    log: { warn() {} },
  });
  expect(await action.managePluginLegacyExecution({ action: 'prepare', instanceId: 'sample' }, async () => {}))
    .toMatchObject({ cleanup: 'unknown', legacyExecution: { admissionBlocked: true, state: 'awaiting-os-restart' } });
  expect(await pending).toBe('PLUGIN_LIFECYCLE_INVALIDATED');
  expect(gate.read('sample').retirement).toBeNull();
  expect(gate.read('sample').currentEpoch).toBeNull();
});

it('does not stop the next account after an asynchronous retirement boundary', async () => {
  const f = fixture(); let finish!: () => void;
  const retiring = new Promise<void>(resolve => { finish = resolve; });
  const revoke = vi.fn(async () => {}); let current = true;
  const action = production({ maintenanceOsBootReady: Promise.resolve(), isGhostInstanceId: () => true,
    requireGhostAvailableForActiveSession() {}, pluginLegacyMaintenance: f.store, pluginRetirement: { retire: () => retiring },
    getGhostGrantConfirmBridge: () => null, getGhostConfirmDialogBridge: () => null, getGhostFormDialogBridge: () => null, mobilePluginPages: null,
    runtimeSingleton: { stop() { current = false; finish(); } }, nodeRuntimeBrokerSingleton: { stopAndWait: revoke }, log: { warn() {} },
  });
  await expect(action.managePluginLegacyExecution({ action: 'prepare', instanceId: 'sample' }, async () => {
    if (!current) throw Error('ACCOUNT_CHANGED');
  })).rejects.toThrow('ACCOUNT_CHANGED');
  expect(revoke).not.toHaveBeenCalled();
  expect(f.store.blocked('sample')).toBeTruthy();
});
