import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { GhostManager } from '../GhostManager.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { GhostConfirmSlot } from '../confirmSlot.js';
import { GhostConfirmDialogBridge } from '../ghostConfirmDialogBridge.js';
import { setPluginEnabled } from '../pluginEnableService.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { writeTestCindyPackage } from './cindyPackageFixture.js';

it('uses the installed receipt and normal disable service to drain a pending confirmation before persisting disabled', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'retirement-store-'));
  const manager = new GhostManager({ getRootDir: () => path.join(root, 'plugins') });
  try {
    const file = await writeTestCindyPackage(path.join(root, 'fixture.cindy'), {
      schemaVersion: 2, id: 'anonymous', name: 'Anonymous', version: '1.0.0',
      kind: 'chip', entry: 'main.js', confirm: true, slots: ['tool'],
      tools: [{ name: 'inspect', description: 'Anonymous inspection' }],
    }, { 'main.js': 'void 0;' });
    const installed = await manager.install(file, { namespace: null });
    if (!('ghost' in installed)) throw Error(JSON.stringify(installed));
    if (installed.ghost.approval.state !== 'approved') throw Error('fixture not approved');
    const revision = installed.ghost.approval.revision;
    const id = installedGhostStoragePart(installed.ghost);
    const bridge = new GhostConfirmDialogBridge({ sendToWindow: () => ({ windowId: 7 }) });
    const gate = new PluginRetirement({
      identity: key => { const record = manager.readInstalledInstanceTarget(key); return record
        ? { owner: 'anonymous', revision: record.approval.revision } : null; },
      scopeOwner: () => 'anonymous', invalidate: key => bridge.invalidate(key), revoke: async () => {},
    });
    expect(gate.read(id).retirement).toBeNull();
    const slot = new GhostConfirmSlot({ getGhost: key => manager.findInstalledInstance(key) ?? null,
      beginOperation: key => gate.begin(key), showConfirm: params => bridge.request(params) });
    const answer = slot.handleRequest(id, { body: 'Anonymous confirm' });
    const epoch = gate.read(id).currentEpoch;
    await setPluginEnabled({
      find: key => manager.findInstalledInstance(key), requireAvailable() {},
      notFound: message => { throw Error(message); }, acquire: () => () => {},
      stop: key => gate.retire(key),
      persist: async (key, enabled, revision, check) => {
        expect(gate.read(id).retirement?.state).toBe('retired');
        expect(await answer).toMatchObject({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED' });
        const result = await manager.setEnabled(key, enabled, revision, check);
        expect(result).toEqual({ ok: true });
      },
      start() {}, didChange: async () => {},
    }, id, false);
    expect(manager.findInstalledInstance(id)?.enabled).toBe(false);
    expect(gate.read(id).retirement).toMatchObject({ epoch, revision, state: 'retired' });
    const restarted = new PluginRetirement({ identity: () => ({ owner: 'anonymous', revision }),
      invalidate() {}, revoke: async () => {} });
    expect(restarted.read(id)).toMatchObject({ previousBoot: 'unknown', retirement: null });
  } finally { manager.disposeNotificationIndex(); await fs.rm(root, { recursive: true, force: true }); }
});
