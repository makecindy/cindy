import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { withGhostInstallLock } from '../ghostInstallLock.js';
import { GhostManager } from '../GhostManager.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { GhostConfirmSlot } from '../confirmSlot.js';
import { GhostConfirmDialogBridge } from '../ghostConfirmDialogBridge.js';
import { setPluginEnabled } from '../pluginEnableService.js';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';

it('uses the installed receipt and normal disable service to drain a pending confirmation before persisting disabled', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'retirement-store-'));
  const manager = new GhostManager({ getRootDir: () => path.join(root, 'plugins') });
  try {
    const file = await writeTestCindyPackage(path.join(root, 'fixture.cindy'), {
      schemaVersion: 2, id: 'anonymous', name: 'Anonymous', version: '1.0.0',
      kind: 'chip', entry: 'main.js', slots: ['tool', 'confirm'],
      tools: [{ name: 'inspect', description: 'Anonymous inspection' }],
    }, { 'main.js': 'void 0;' });
    const installed = await manager.install(file, { namespace: null });
    if (!('ghost' in installed)) throw Error(JSON.stringify(installed));
    if (installed.ghost.approval.state !== 'approved') throw Error('fixture not approved');
    const revision = installed.ghost.approval.revision;
    const id = installedGhostStoragePart(installed.ghost);
    await manager.setEnabled(installedGhostPhysicalRelId(installed.ghost), true);
    expect(manager.findInstalledInstance(id)?.enabled).toBe(true);
    expect(manager.findInstalledInstance(id)?.manifest.confirm).toBe(true);
    const shown = vi.fn(() => ({ windowId: 7 }));
    const bridge = new GhostConfirmDialogBridge({ sendToWindow: shown });
    const gate = new PluginRetirement({
      log: { warn() {} },
      identity: key => { const record = manager.readInstalledInstanceTarget(key); return record
        ? { owner: 'anonymous', revision: record.approval.revision } : null; },
      scopeOwner: () => 'anonymous', invalidate: key => bridge.invalidate(key), revoke: async () => {},
    });
    const slot = new GhostConfirmSlot({ getGhost: key => manager.findInstalledInstance(key) ?? null,
      beginOperation: key => gate.begin(key), showConfirm: params => bridge.request(params) });
    const answer = slot.handleRequest(id, { body: 'Anonymous confirm' });
    expect(shown).toHaveBeenCalledOnce();
    await setPluginEnabled({
      find: key => manager.findInstalledInstance(key), requireAvailable() {},
      notFound: message => { throw Error(message); }, acquire: () => () => {},
      stop: key => gate.retire(key),
      persist: async (key, enabled, revision, check) => {
        expect(await answer).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' });
        const result = await manager.setEnabled(key, enabled, revision, check);
        expect(result).toEqual({ ok: true });
      },
      start() {}, didChange: async () => {}, assertRestartNotRequired: (key, cause) => gate.assertRestartNotRequired(key, cause),
    }, id, false);
    expect(manager.findInstalledInstance(id)?.enabled).toBe(false);
    expect(manager.findInstalledInstance(id)?.approval).toMatchObject({ state: 'approved', revision });
    expect(gate.admit(id)).toBeNull();
    const next = gate.begin(id); expect(next.current()).toBe(true); next.release();
  } finally { manager.disposeNotificationIndex(); await fs.rm(root, { recursive: true, force: true }); }
});

it.each(['reconcile-first', 'toggle-first', 'disable-cleanup'] as const)('serializes production Desktop toggles without lock inversion: %s', async order => {
  const ghostId = 'toggle-' + order;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'retirement-toggle-'));
  const manager = new GhostManager({ getRootDir: () => path.join(root, 'plugins') });
  try {
    const file = await writeTestCindyPackage(path.join(root, 'fixture.cindy'), {
      schemaVersion: 2, id: ghostId, name: 'Toggle', version: '1.0.0', kind: 'chip', entry: 'main.js',
      slots: ['tool'], tools: [{ name: 'inspect', description: 'Anonymous inspection' }],
    }, { 'main.js': 'void 0;' });
    const installed = await manager.install(file, { namespace: null });
    if (!('ghost' in installed)) throw Error(JSON.stringify(installed));
    const id = installedGhostStoragePart(installed.ghost);
    await manager.setEnabled(installedGhostPhysicalRelId(installed.ghost), true);
    const gate = new PluginRetirement({ log: { warn() {} }, identity: key => {
      const ghost = manager.findInstalledInstance(key);
      return ghost?.enabled && ghost.approval.state === 'approved' ? { owner: 'owner', revision: ghost.approval.revision } : null;
    }, invalidate() {}, revoke: async () => {} });
    let finish!: () => void, entered!: () => void;
    const paused = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { finish = resolve; });
    const started = vi.fn(() => { expect(gate.admit(id)).toBeNull(); });
    const clearCandidates = vi.fn();
    let changes = 0;
    const { setGhostEnabledForUser } = createGhostProductionCallbacks<{
      setGhostEnabledForUser(id: string, enabled: boolean): Promise<unknown>;
    }>({ functions: ['setGhostEnabledForUser'] })({
      getGhostManager: () => manager, findGhostForPhysicalStoragePart: (key: string) => manager.findInstalledInstance(key),
      requireGhostAvailableForActiveSession() {}, throwIpcError: (code: string) => { throw Error(code); },
      beginGhostMutation: () => () => {}, captureGhostMutationOwner() {}, pluginDeviceSync: { beginMutation: () => () => {} },
      pluginRetirement: gate, pluginDownloads: { revokeConfirmations() {} }, modelPickerSingleton: null, getGhostRuntime: () => ({ stop() {}, resetFuse() {} }),
      getGhostNodeRuntimeBroker: () => ({ stop() {} }), getGhostSubscriptionGateway: () => ({ dropGhost() {} }),
      getGhostAgentSlot: () => ({ clearGhost() {} }), getGhostErrandSlot: () => ({ clearGhost() {} }),
      getGhostLibrarySlot: () => ({ disposeGhost: async () => {} }), suspendGhostUnreadProjection() {}, resumeGhostUnreadProjection() {},
      clearPluginImPairingCandidates: clearCandidates,
      spawnIfResident: started, refreshMivoLibraryExtraDirGrant: async () => {
        if (++changes === 1 && order !== 'reconcile-first') { entered(); await resume; }
      }, log: { warn() {} },
    });
    const reconcile = () => manager.runExclusiveMutation(async () => {
      if (order === 'reconcile-first') { entered(); await resume; }
      await withGhostInstallLock(ghostId, async () => {});
    });
    const first = order === 'reconcile-first' ? reconcile() : setGhostEnabledForUser(id, false);
    await paused;
    const second = order === 'disable-cleanup' ? setGhostEnabledForUser(id, true)
      : order === 'reconcile-first' ? setGhostEnabledForUser(id, false) : reconcile();
    const settled = Promise.all([first, second]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(started).not.toHaveBeenCalled();
    finish();
    await settled;
    expect(clearCandidates).toHaveBeenCalledExactlyOnceWith(id);
    expect(manager.findInstalledInstance(id)?.enabled).toBe(order === 'disable-cleanup');
    if (order === 'disable-cleanup') expect(started).toHaveBeenCalledOnce();
    await manager.runExclusiveMutation(async () => {});
  } finally { manager.disposeNotificationIndex(); await fs.rm(root, { recursive: true, force: true }); }
});
