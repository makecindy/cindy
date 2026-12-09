import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { BrowserWindow, ipcMain, session } from 'electron';
import { configureUserDataDir } from '../../src/main/userDataPath.js';
import { activeOwnerScopeKey, commitActiveAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../src/main/appSessionState.js';
import { tryGetDbClient } from '../../src/main/localDb/client/current.js';
import { GhostManager } from '../../src/main/cindy-brain/GhostManager.js';
import { GhostRuntime } from '../../src/main/cindy-brain/runtime/GhostRuntime.js';
import { electronSandboxAdapter, ghostIdForLogicWebContents, setGhostKvStore } from '../../src/main/cindy-brain/runtime/electronSandboxAdapter.js';
import { ownerScopedGhostPartitionForInstalledGhost } from '../../src/main/cindy-brain/ghostWebviewPartition.js';
import { createGhostKvStore } from '../../src/main/cindy-brain/ghostKvStore.js';
import { installedGhostStoragePart } from '../../src/shared/pluginIdentity.js';
import { PluginRetirement } from '../../src/main/cindy-brain/pluginRetirement.js';
import { writeTestCindyPackage } from '../../src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { addRestartRecord, listRestartRecords, removeRestartRecord } from '../../src/main/agent-app-update/restartRecords.js';
import { createAgentAppUpdateService } from '../../src/main/agent-app-update/agentAppUpdateService.js';

export async function run(root: string) {
  configureUserDataDir(path.join(root, 'profile', 'userData'));
  assert.equal(tryGetDbClient(), null);
  const owner = commitActiveAppSession('local');
  const ownerRoot = ownerScopedUserDataPath();
  assert.ok(ownerRoot.startsWith(path.join(root, 'profile') + path.sep));
  const manager = new GhostManager({ getRootDir: () => ownerScopedUserDataPath('plugins') });
  const runtime = new GhostRuntime({ adapter: electronSandboxAdapter });
  const checks: string[] = [];
  try {
    const file = await writeTestCindyPackage(path.join(root, 'anonymous.cindy'), {
      schemaVersion: 2, id: 'anonymous-assembly', name: 'Anonymous assembly', version: '1.0.0',
      kind: 'chip', entry: 'main.js', slots: ['tool'], tools: [{ name: 'inspect', description: 'Anonymous inspection' }],
    }, { 'main.js': 'globalThis.anonymousReady = true;' });
    await manager.listAsync();
    let ghost = manager.findInstalledInstance('_root__anonymous-assembly');
    if (!ghost) {
      const result = await manager.install(file, { namespace: null });
      if (!('ghost' in result)) throw Error(JSON.stringify(result));
      ghost = result.ghost;
    }
    assert.equal(ghost.approval.state, 'approved');
    const id = installedGhostStoragePart(ghost);
    const scope = () => JSON.stringify([activeOwnerScopeKey(), getActiveDataOwnerPushStamp().ownerGeneration]);
    const gate = new PluginRetirement({
      identity: key => {
        const target = manager.readInstalledInstanceTarget(key);
        return target?.approval.state === 'approved' ? { owner: scope(), revision: target.approval.revision } : null;
      }, scopeOwner: scope, invalidate() {}, revoke: async key => { runtime.stop(key); },
    });
    const kv = createGhostKvStore({ getRootDir: () => ownerScopedUserDataPath('ghost-kv') });
    const target = (key: string) => {
      const record = manager.readInstalledInstanceTarget(key);
      return record ? JSON.stringify([scope(), record.approval, record.dir]) : null;
    };
    setGhostKvStore({ ...kv, captureTarget: target, isTargetCurrent: (key, expected) => expected !== null && target(key) === expected });
    ipcMain.handle('ghost-pipe:ping', event => {
      const resolved = ghostIdForLogicWebContents(event.sender.id);
      if (resolved !== id) throw Error('PERMISSION_DENIED');
      return { ok: true, id: resolved };
    });
    ipcMain.handle('ghost-pipe:send', (event, payload) => {
      const resolved = ghostIdForLogicWebContents(event.sender.id);
      if (resolved !== id || event.senderFrame !== event.sender.mainFrame) throw Error('PERMISSION_DENIED');
      if (payload?.type === 'host-request' && payload.kind === 'lifecycle') return gate.read(resolved);
      throw Error('Unsupported anonymous operation');
    });
    const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, owner);
    assert.ok(partition);
    const spawned = await runtime.spawn(ghost);
    assert.equal(spawned.ok, true);
    const win = BrowserWindow.getAllWindows().find(w => ghostIdForLogicWebContents(w.webContents.id) === id);
    assert.ok(win);
    const senderId = win.webContents.id;
    assert.equal(win.webContents.session, session.fromPartition(partition));
    assert.deepEqual(await win.webContents.executeJavaScript('({ require: typeof require, process: typeof process, cindy: typeof cindy })'), { require: 'undefined', process: 'undefined', cindy: 'object' });
    assert.equal(win.isVisible(), false);
    assert.equal(win.isFocused(), false);
    assert.equal(await win.webContents.executeJavaScript('globalThis.anonymousReady'), true);
    const snapshot = await win.webContents.executeJavaScript('cindy.host.lifecycle()');
    assert.equal(snapshot.currentEpoch, null);
    assert.equal(snapshot.retirement, null);
    checks.push('real-approved-install-receipt', 'real-local-owner-root', 'real-secure-adapter-partition-and-sender', 'production-preload-public-query-no-admission');
    const prior = await fs.readFile(path.join(root, 'results.json'), 'utf8').then(JSON.parse, () => null);
    const markerFile = path.join(ownerRoot, 'agent-app-update.json');
    if (prior) {
      const notices: string[] = [];
      const records = listRestartRecords(markerFile);
      assert.equal(records.length, 1);
      assert.equal(records[0]!.pid, prior.processId);
      const updater = createAgentAppUpdateService({
        appVersion: () => '0.1.171', platform: process.platform, supportsUnattendedInstall: () => true, pid: process.pid, now: Date.now,
        check: async () => { throw Error('unexpected update check'); }, apply: async () => { throw Error('unexpected install'); },
        readAutoUpdate: () => false, writeAutoUpdate: () => { throw Error('unexpected settings write'); },
        resolveCaller: () => 'unavailable', countOtherRunningTasks: () => 0, hasBackgroundWork: async () => false,
        requestHostPermission: async () => { throw Error('unexpected confirmation'); }, waitForCallerTurnToEnd: async () => {},
        captureOwner: () => ({ ownerId: owner.dataOwnerId! }), isOwnerCurrent: value => value.ownerId === getActiveAppSession().dataOwnerId,
        marker: { list: () => listRestartRecords(markerFile), add: (_owner, record) => addRestartRecord(markerFile, record), remove: (_owner, requestId) => removeRestartRecord(markerFile, requestId) },
        notify: async (_owner, _session, _client, text) => { notices.push(text); return 'written'; },
        compareVersions: (candidate, current) => candidate === current ? 'same' : candidate! > current ? 'newer' : 'older', translate: key => key,
      });
      await updater.deliverPendingResult();
      assert.deepEqual(notices, ['update.agentInstall.succeeded']);
      assert.deepEqual(listRestartRecords(markerFile), []);
      assert.notEqual(snapshot.bootId, prior.snapshot.bootId);
      await gate.retire(id);
      assert.deepEqual(await win.webContents.executeJavaScript('cindy.host.lifecycle()'), snapshot);
      assert.equal(snapshot.previousBoot, 'unknown');
      await fs.writeFile(path.join(root, 'restart-results.json'), JSON.stringify({ processId: process.pid, snapshot, notices, records,
        checks: [...checks, 'normal-restart-notification-does-not-certify-retirement', 'same-owner-revision-new-boot-remains-unknown'],
      }, null, 2));
    } else {
      assert.equal(gate.admit(id), null);
      const active = gate.read(id);
      await gate.retire(id);
      assert.equal(win.isDestroyed(), true);
      assert.equal(ghostIdForLogicWebContents(senderId), null);
      const retired = gate.read(id);
      assert.equal(retired.retirement?.state, 'retired');
      assert.equal(retired.retirement?.epoch, active.currentEpoch);
      checks.push('retirement-revokes-real-sender-and-webcontents');
      commitActiveAppSession('signed-out');
      assert.equal(gate.read(id).retirement, null);
      assert.equal(ownerScopedGhostPartitionForInstalledGhost(ghost, getActiveAppSession()), null);
      commitActiveAppSession('local');
      assert.notEqual(ownerScopedGhostPartitionForInstalledGhost(ghost, getActiveAppSession()), partition);
      assert.equal(gate.read(id).retirement, null);
      checks.push('signed-out-no-partition-no-receipt', 'owner-generation-change-no-old-receipt');
      addRestartRecord(markerFile, { requestId: 'anonymous-upgrade', sessionId: 'anonymous-task', fromVersion: '0.1.170', targetVersion: '0.1.171', requestedAt: Date.now(), pid: process.pid });
      await fs.writeFile(path.join(root, 'results.json'), JSON.stringify({ processId: process.pid, snapshot: retired, owner, ownerRoot, partition, checks,
        real: ['GhostManager and installation store', 'appSessionState and ownerScopedUserDataPath', 'electronSandboxAdapter and sender map', 'secure WebPreferences', 'production ghostPreload and page bridge', 'PluginRetirement', 'restartRecords and updater notification service'],
        fixture: ['entrypoint instead of full bootstrap', 'IPC handler registration', 'KV target binding composition', 'local anonymous account', 'updater notification sink and version metadata; no installer spawn'],
        notCovered: ['packaged bootstrap and normal updater execution', 'legacy predecessor instance/epoch/worker closure proof', 'cloud login', 'production historical request outcome'],
      }, null, 2));
    }
    assert.equal(tryGetDbClient(), null);
  } finally { runtime.destroyAll(); manager.disposeNotificationIndex(); }
}
