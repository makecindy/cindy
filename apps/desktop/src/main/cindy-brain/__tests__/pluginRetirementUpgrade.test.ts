import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createAgentAppUpdateService } from '../../agent-app-update/agentAppUpdateService.js';
import { addRestartRecord, listRestartRecords, removeRestartRecord } from '../../agent-app-update/restartRecords.js';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const production = createGhostProductionCallbacks<{
  send(event: { sender: { id: number } }, payload: unknown): Promise<unknown>;
}>({ callbacks: { send: ['ipcMain.handle', 'ghost-pipe:send'] } });

it.each(['upgraded', 'same-pid', 'corrupt', 'caller-certificate'] as const)(
  'keeps public retirement unknown after normal updater delivery with %s evidence', async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retirement-upgrade-'));
    const file = path.join(root, 'update.json');
    const identity = () => ({ owner: 'anonymous', revision: 'same-revision' });
    const old = new PluginRetirement({ identity, invalidate() {}, revoke: async () => {} });
    old.admit('anonymous');
    await old.retire('anonymous');
    const retired = old.read('anonymous').retirement;
    expect(retired?.state).toBe('retired');
    const gate = new PluginRetirement({ identity, invalidate: vi.fn(), revoke: vi.fn(async () => {}) });
    const activity = vi.fn();
    const pipe = production({ ghostIdForLogicWebContents: () => 'anonymous', requireGhostAvailableForActiveSession() {},
      noteGhostRuntimeActivity: activity, noteGhostAutonomousActivity: activity, readPluginRetirement: (id: string) => gate.read(id),
    });
    const bridge = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'anonymous' }),
      send: payload => pipe.send({ sender: { id: 7 } }, payload) });
    try {
      const marker = { requestId: 'update-1', sessionId: 'task-1', fromVersion: '0.1.170', targetVersion: '0.1.171', requestedAt: 1000, pid: mode === 'same-pid' ? 22 : 11 };
      addRestartRecord(file, marker);
      if (mode === 'corrupt') fs.writeFileSync(file, '{');
      if (mode === 'caller-certificate') {
        fs.writeFileSync(file, JSON.stringify({ records: [{ ...marker, retirement: retired, oldProcessExited: true, oldWorkersDrained: true }] }));
        expect(listRestartRecords(file)).toEqual([marker]);
      }
      const notify = vi.fn(async () => 'written' as const);
      const unexpected = () => { throw Error('Unexpected update mutation'); };
      const service = createAgentAppUpdateService({
        appVersion: () => '0.1.171', platform: 'darwin', supportsUnattendedInstall: () => true, pid: 22, now: () => 2000,
        check: unexpected, apply: unexpected, readAutoUpdate: () => false, writeAutoUpdate: unexpected,
        resolveCaller: () => 'unavailable', countOtherRunningTasks: () => 0, hasBackgroundWork: async () => false,
        requestHostPermission: unexpected, waitForCallerTurnToEnd: async () => {},
        captureOwner: () => ({ ownerId: 'anonymous' }), isOwnerCurrent: owner => owner.ownerId === 'anonymous',
        marker: { list: () => listRestartRecords(file), add: (_owner, value) => addRestartRecord(file, value), remove: (_owner, requestId) => removeRestartRecord(file, requestId) },
        notify, compareVersions: () => 'newer', translate: key => key,
      });
      const before = await bridge.api.host.lifecycle();
      await service.deliverPendingResult();
      expect(notify).toHaveBeenCalledTimes(mode === 'same-pid' || mode === 'corrupt' ? 0 : 1);
      if (notify.mock.calls.length) expect(notify.mock.calls[0]).toContain('update.agentInstall.succeeded');
      await gate.retire('anonymous');
      expect(await bridge.api.host.lifecycle()).toEqual(before);
      expect(before).toMatchObject({ previousBoot: 'unknown', retirement: null, currentEpoch: null, currentRevision: 'same-revision' });
      expect(before).not.toHaveProperty('bootId', retired?.bootId);
      expect(await pipe.send({ sender: { id: 7 } }, { type: 'host-request', kind: 'lifecycle', retirement: retired, oldProcessExited: true })).toEqual(before);
      expect(activity).not.toHaveBeenCalled();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  },
);
