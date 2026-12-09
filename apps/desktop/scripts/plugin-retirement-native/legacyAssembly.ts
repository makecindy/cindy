import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BrowserWindow, ipcMain } from 'electron';
import { configureUserDataDir } from '../../src/main/userDataPath.js';
import { commitActiveAppSession, getActiveAppSession, ownerScopedUserDataPath } from '../../src/main/appSessionState.js';
import { tryGetDbClient } from '../../src/main/localDb/client/current.js';
import { readSchemaMigrationBootIdentity } from '../../src/main/localDb/schemaMigrationBootIdentity.js';
import { GhostManager } from '../../src/main/cindy-brain/GhostManager.js';
import { GhostRuntime } from '../../src/main/cindy-brain/runtime/GhostRuntime.js';
import { electronSandboxAdapter, ghostIdForLogicWebContents, setGhostKvStore } from '../../src/main/cindy-brain/runtime/electronSandboxAdapter.js';
import { createGhostKvStore } from '../../src/main/cindy-brain/ghostKvStore.js';
import { installedGhostStoragePart } from '../../src/shared/pluginIdentity.js';
import { ghostInstallApprovalToken } from '../../src/shared/ghost.js';
import { PluginRetirement } from '../../src/main/cindy-brain/pluginRetirement.js';
import { PluginLegacyMaintenance } from '../../src/main/cindy-brain/pluginLegacyMaintenance.js';
import { GhostFsSlot } from '../../src/main/cindy-brain/fsSlot.js';
import { writeTestCindyPackage } from '../../src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { XdtHelperToolRegistry } from '../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerHostDiagnosticsTools } from '../../../../packages/lizi-mcps/src/xdt-helper/host_diagnostics.js';

export async function run(root: string) {
  configureUserDataDir(path.join(root, 'profile', 'userData'));
  assert.equal(tryGetDbClient(), null);
  commitActiveAppSession('local');
  assert.ok(ownerScopedUserDataPath().startsWith(path.join(root, 'profile') + path.sep));
  const manager = new GhostManager({ getRootDir: () => ownerScopedUserDataPath('plugins') });
  const actualOsBoot = await readSchemaMigrationBootIdentity();
  assert.ok(actualOsBoot);
  let osBoot = actualOsBoot;
  const installed = (id: string) => {
    const facts = manager.readInstalledInstanceTarget(id);
    return facts === undefined ? manager.findInstalledInstance(id) : facts;
  };
  const maintenance = new PluginLegacyMaintenance({ osBoot: () => osBoot, context: id => {
    const target = installed(id); const owner = getActiveAppSession();
    return target?.approval.state === 'approved' && owner.dataOwnerId ? {
      directory: ownerScopedUserDataPath('plugin-execution-maintenance'),
      owner: JSON.stringify([owner.mode, owner.dataOwnerId]), revision: target.approval.revision,
    } : null;
  } });
  const gate = new PluginRetirement({ identity: id => {
    const target = installed(id); return target?.approval.state === 'approved'
      ? { owner: getActiveAppSession().dataOwnerId!, revision: target.approval.revision } : null;
  }, admissionBlocked: id => maintenance.blocked(id), invalidate() {}, revoke: async id => runtime.stop(id) });
  const runtime = new GhostRuntime({ adapter: electronSandboxAdapter, startBlockedReason: id => gate.admit(id) });
  const files = new GhostFsSlot({ getGhost: id => manager.findInstalledInstance(id) ?? null,
    beginOperation: id => gate.begin(id), dataRootDir: () => ownerScopedUserDataPath('ghost-fs'),
    callInfo: () => null, inFlightCallInfo: () => null, getSessionSnapshot: async () => null,
    requestWriteConfirm: async () => ({ confirmed: false, reason: 'cancelled' }), writeSaveDeposit: async () => null });
  const publicView = (id: string) => ({ ...gate.read(id), legacyExecution: maintenance.read(id) });
  const kv = createGhostKvStore({ getRootDir: () => ownerScopedUserDataPath('ghost-kv') });
  const target = (id: string) => { const value = installed(id); return value ? JSON.stringify(value.approval) : null; };
  setGhostKvStore({ ...kv, captureTarget: target, isTargetCurrent: (id, expected) => expected !== null && target(id) === expected });
  ipcMain.handle('ghost-pipe:ping', event => {
    const id = ghostIdForLogicWebContents(event.sender.id); assert.ok(id); return { ok: true, id };
  });
  ipcMain.handle('ghost-pipe:send', (event, payload) => {
    const id = ghostIdForLogicWebContents(event.sender.id); assert.ok(id);
    assert.equal(event.senderFrame, event.sender.mainFrame);
    if (payload?.type === 'host-request' && payload.kind === 'lifecycle') return publicView(id);
    throw Error('Unexpected anonymous request');
  });
  const registry = new XdtHelperToolRegistry();
  registerHostDiagnosticsTools(registry, { getPluginRuntimeStatus: async () => ({}), readHostLogs: async () => ({}),
    managePluginLegacyExecution: async args => {
      if (args.action === 'prepare') { maintenance.prepare(args.instanceId); await gate.retire(args.instanceId); }
      if (args.action === 'release-replacement') maintenance.releaseReplacement(args.instanceId, args.maintenanceId!, args.replacementRevision!);
      return { ok: true, legacyExecution: maintenance.read(args.instanceId) };
    },
  }, () => ({ agentKind: 'codex', workingDir: root, sessionId: 'anonymous-maintenance' }));
  const call = async (args: Record<string, unknown>) => {
    const result = await registry.call('manage_plugin_legacy_execution', args);
    const content = result.content[0]; assert.equal(content?.type, 'text');
    return JSON.parse((content as { text: string }).text);
  };
  const install = async (version: string) => {
    const file = await writeTestCindyPackage(path.join(root, 'sample-' + version + '.cindy'), {
      schemaVersion: 3, minCindyVersion: '0.1.122', id: 'anonymous-legacy', name: 'Anonymous', version,
      entry: 'main.js', fs: true, tools: [{ name: 'inspect', description: 'Anonymous' }],
    }, { 'main.js': 'globalThis.anonymousReady = true;' });
    const existing = manager.findInstalledInstance('_root__anonymous-legacy');
    const result = existing ? await manager.update(file, { namespace: null, expectedInstalledApproval: ghostInstallApprovalToken(existing.approval) })
      : await manager.install(file, { namespace: null });
    if (!('ghost' in result)) throw Error(JSON.stringify(result));
    return result.ghost;
  };
  const checks: string[] = [];
  try {
    await manager.listAsync();
    let ghost = manager.findInstalledInstance('_root__anonymous-legacy') ?? await install('1.0.0');
    const id = installedGhostStoragePart(ghost);
    const prior = await fs.readFile(path.join(root, 'results.json'), 'utf8').then(JSON.parse, () => null);
    if (!prior) {
      assert.equal((await runtime.spawn(ghost)).ok, true);
      const win = BrowserWindow.getAllWindows().find(w => ghostIdForLogicWebContents(w.webContents.id) === id); assert.ok(win);
      assert.equal(win.isVisible(), false); assert.equal(win.isFocused(), false);
      assert.equal((await win.webContents.executeJavaScript('cindy.host.lifecycle()')).legacyExecution.state, 'unprepared');
      assert.equal((await files.handleFsRequest(id, { root: 'data', op: 'write', path: 'kept.txt', content: 'anonymous preserved' })).ok, true);
      const prepared = await call({ action: 'prepare', instance_id: id });
      assert.equal(prepared.legacyExecution.state, 'awaiting-os-restart');
      assert.equal(win.isDestroyed(), true);
      assert.equal((await runtime.spawn(ghost)).ok, false);
      assert.equal((await files.handleFsRequest(id, { root: 'data', op: 'write', path: 'late.txt', content: 'forbidden' })).ok, false);
      assert.equal(await fs.readFile(ownerScopedUserDataPath('ghost-fs', id, 'kept.txt'), 'utf8'), 'anonymous preserved');
      checks.push('real-owner-installation-and-secure-sender', 'production-preload-read-only-query', 'durable-prepare-through-public-tool-schema',
        'real-guest-terminated', 'replacement-spawn-denied', 'real-fs-stale-write-denied-preserved-file');
      await fs.writeFile(path.join(root, 'results.json'), JSON.stringify({ processId: process.pid, actualOsBoot, prepared, checks }, null, 2));
      return;
    }
    assert.notEqual(process.pid, prior.processId); assert.equal(actualOsBoot, prior.actualOsBoot);
    const before = await call({ action: 'inspect', instance_id: id });
    assert.equal(before.legacyExecution.state, 'awaiting-os-restart');
    assert.equal((await runtime.spawn(ghost)).ok, false);
    ghost = await install('1.0.1');
    assert.equal(ghost.approval.state, 'approved');
    const approval = installed(id)?.approval;
    assert.ok(approval?.state === 'approved');
    const revision = approval.revision;
    const release = { action: 'release-replacement', instance_id: id, maintenance_id: before.legacyExecution.maintenanceId, replacement_revision: revision };
    assert.equal((await call(release)).ok, false);
    checks.push('real-second-main-same-os-no-false-evidence', 'real-approved-update-still-quarantined');
    osBoot = 'anonymous-test-only-next-os-boot';
    assert.equal((await call({ action: 'inspect', instance_id: id })).legacyExecution.state, 'execution-fenced');
    assert.equal((await call(release)).legacyExecution.state, 'replacement-enabled');
    assert.equal((await runtime.spawn(ghost)).ok, true);
    const win = BrowserWindow.getAllWindows().find(w => ghostIdForLogicWebContents(w.webContents.id) === id); assert.ok(win);
    const view = await win.webContents.executeJavaScript('cindy.host.lifecycle()');
    assert.equal(view.legacyExecution.historicalOutcome, 'unknown'); assert.equal(view.retirement, null);
    assert.equal((await files.handleFsRequest(id, { root: 'data', op: 'write', path: 'new.txt', content: 'anonymous replacement' })).ok, true);
    assert.equal(await fs.readFile(ownerScopedUserDataPath('ghost-fs', id, 'kept.txt'), 'utf8'), 'anonymous preserved');
    checks.push('simulated-boot-only-explicit-replacement-release', 'real-replacement-guest-public-unknown-history', 'real-new-fs-write-with-old-file-preserved');
    await fs.writeFile(path.join(root, 'restart-results.json'), JSON.stringify({ processId: process.pid, actualOsBoot, view, checks,
      boundaries: { real: ['OS probe', 'two Electron mains', 'owner paths', 'install receipts', 'secure sandbox', 'sender', 'public tool schema', 'file IO'],
        fixture: ['Host action/account authorization assembly', 'positive OS boundary after same-OS rejection'],
        notTested: ['actual OS restart', 'full production bootstrap', 'packaged upgrade', 'deployed incident', 'consumer business archival'] } }, null, 2));
  } finally { runtime.destroyAll(); files.disposeAll(); manager.disposeNotificationIndex(); }
}
