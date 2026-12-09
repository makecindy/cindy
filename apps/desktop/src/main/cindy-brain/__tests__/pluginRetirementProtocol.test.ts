import { expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import { PluginRetirement } from '../pluginRetirement.js';

const production = createGhostProductionCallbacks<{
  send(event: { sender: { id: number } }, payload: unknown): Promise<unknown>;
}>({ callbacks: { send: ['ipcMain.handle', 'ghost-pipe:send'] } });

it('projects only the authenticated sender instance without admission, activity or caller-supplied evidence', async () => {
  const gate = new PluginRetirement({ identity: () => ({ owner: 'A', revision: 'r1' }),
    invalidate: vi.fn(), revoke: vi.fn(async () => {}) });
  const activity = vi.fn(), query = vi.fn(id => gate.read(id));
  const pipe = production({
    ghostIdForLogicWebContents: (sender: number) => sender === 7 ? 'anonymous' : null,
    requireGhostAvailableForActiveSession: vi.fn(),
    throwIpcError: () => { throw Error('PERMISSION_DENIED'); },
    noteGhostRuntimeActivity: activity, noteGhostAutonomousActivity: activity,
    readPluginRetirement: query,
  });
  const bridge = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'anonymous' }),
    send: payload => pipe.send({ sender: { id: 7 } }, payload) });
  const before = gate.read('anonymous');
  expect(await bridge.api.host.lifecycle()).toEqual(before);
  expect(await pipe.send({ sender: { id: 7 } }, {
    type: 'host-request', kind: 'lifecycle', instanceId: 'another', retired: true, epoch: 'forged',
  })).toEqual(before);
  expect(query.mock.calls).toEqual([['anonymous'], ['anonymous']]);
  expect(activity).not.toHaveBeenCalled();
  expect(gate.read('anonymous')).toEqual(before);
  await expect(pipe.send({ sender: { id: 8 } }, { type: 'host-request', kind: 'lifecycle' })).rejects.toThrow('PERMISSION_DENIED');
  expect(query).toHaveBeenCalledTimes(2);
});

it('leaves the authenticated lifecycle projection readable while rejecting all quarantined logic requests before dispatch', async () => {
  const dispatch = vi.fn(), activity = vi.fn();
  const view = { legacyExecution: { state: 'awaiting-os-restart', historicalOutcome: 'unknown' } };
  const pipe = production({ ghostIdForLogicWebContents: () => '_root__anonymous',
    requireGhostAvailableForActiveSession() {}, readPluginRetirement: () => view,
    pluginLegacyMaintenance: { blocked: () => 'PLUGIN_LEGACY_EXECUTION_BLOCKED' },
    executionPipe: dispatch, noteGhostRuntimeActivity: activity, noteGhostAutonomousActivity: activity,
  });
  expect(await pipe.send({ sender: { id: 7 } }, { type: 'host-request', kind: 'lifecycle' })).toEqual(view);
  await expect(pipe.send({ sender: { id: 7 } }, { type: 'fs-request', op: 'write' })).rejects.toThrow('LIFECYCLE_INVALIDATED');
  await expect(pipe.send({ sender: { id: 7 } }, { type: 'fetch-request' })).rejects.toThrow('LIFECYCLE_INVALIDATED');
  expect(dispatch).not.toHaveBeenCalled(); expect(activity).not.toHaveBeenCalled();
});
