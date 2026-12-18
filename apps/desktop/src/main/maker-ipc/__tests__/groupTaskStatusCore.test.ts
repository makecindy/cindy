import { describe, expect, it, vi } from 'vitest';
import {
  mapPluginObserveStatusToGroupTaskState,
  readRemoteGroupTaskStatusesCore,
  resolveLocalGroupTaskStatus,
} from '../groupTaskStatusCore.js';

describe('groupTaskStatusCore', () => {
  it('resolves local task status for deleted, archived, provisioning, queued, and idle phases', () => {
    expect(resolveLocalGroupTaskStatus({
      title: 'Gone', status: 'deleted', phase: 'idle', activeOrQueued: false,
    })).toBeNull();
    expect(resolveLocalGroupTaskStatus({
      title: 'Archived silent', status: 'archived', phase: 'idle', activeOrQueued: false,
    })).toEqual({ title: 'Archived silent', state: 'idle', archived: true });
    expect(resolveLocalGroupTaskStatus({
      title: 'Provisioning worktree', status: 'active', phase: 'provisioning', activeOrQueued: true,
    })).toEqual({ title: 'Provisioning worktree', state: 'running', activeOrQueued: true });
    expect(resolveLocalGroupTaskStatus({
      title: 'Queued turn', status: 'active', phase: 'idle', activeOrQueued: true,
    })).toEqual({ title: 'Queued turn', state: 'running', activeOrQueued: true });
    expect(resolveLocalGroupTaskStatus({
      title: 'Fresh idle', status: 'active', phase: 'idle', activeOrQueued: false,
    })).toEqual({ title: 'Fresh idle' });
  });

  it('maps observed sidebar statuses consistently', () => {
    expect(mapPluginObserveStatusToGroupTaskState('running', false)).toBe('running');
    expect(mapPluginObserveStatusToGroupTaskState('awaiting', false)).toBe('waiting');
    expect(mapPluginObserveStatusToGroupTaskState('error', false)).toBe('failed');
    expect(mapPluginObserveStatusToGroupTaskState('done', false)).toBe('idle');
    expect(mapPluginObserveStatusToGroupTaskState('idle', false)).toBeUndefined();
    expect(mapPluginObserveStatusToGroupTaskState('idle', true)).toBe('idle');
  });

  it('batches remote device reads and distinguishes deleted tasks from offline or disabled peers', async () => {
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
      const first = args[0];
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        return {
          ok: true as const,
          result: {
            sessions: [
              { id: 't-run', status: 'running' },
              { id: 't-wait', status: 'awaiting' },
              { id: 't-err', status: 'error' },
              { id: 't-done', status: 'done' },
            ],
          },
        };
      }
      return {
        ok: true as const,
        result: [
          { id: 't-run', title: 'Remote build', status: 'active' },
          { id: 't-wait', title: 'Needs ok', status: 'active' },
          { id: 't-err', title: 'Broken', status: 'active' },
          { id: 't-done', title: 'Quiet done', status: 'archived' },
          { id: 't-del', title: 'Removed', status: 'deleted' },
        ],
      };
    });
    const basePorts = {
      canUseDeviceLink: () => true,
      isPeerLocallyOffline: () => false,
      listDevices: async () => [{
        deviceId: 'mac-b',
        platform: 'darwin',
        online: true,
        controlEnabled: true,
        remoteControlEnabled: true,
      }],
      invoke,
    };

    const found = await readRemoteGroupTaskStatusesCore(basePorts, 'mac-b', [
      't-run', 't-wait', 't-err', 't-done', 't-del', 't-missing',
    ]);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(found.get('t-run')).toEqual({ title: 'Remote build', state: 'running', activeOrQueued: true });
    expect(found.get('t-wait')).toEqual({ title: 'Needs ok', state: 'waiting', activeOrQueued: true });
    expect(found.get('t-err')).toEqual({ title: 'Broken', state: 'failed' });
    expect(found.get('t-done')).toEqual({ title: 'Quiet done', state: 'idle', archived: true });
    expect(found.get('t-del')).toBeNull();
    expect(found.get('t-missing')).toBeNull();

    const offline = await readRemoteGroupTaskStatusesCore({
      ...basePorts,
      isPeerLocallyOffline: () => true,
    }, 'mac-b', ['t-run']);
    expect(offline.size).toBe(0);

    const disabled = await readRemoteGroupTaskStatusesCore({
      ...basePorts,
      listDevices: async () => [{
        deviceId: 'mac-b',
        platform: 'darwin',
        online: true,
        controlEnabled: true,
        remoteControlEnabled: false,
      }],
    }, 'mac-b', ['t-run']);
    expect(disabled.size).toBe(0);

    const timedOut = await readRemoteGroupTaskStatusesCore({
      ...basePorts,
      invoke: () => new Promise(() => {}),
    }, 'mac-b', ['t-run'], 10);
    expect(timedOut.size).toBe(0);
  });
});
