// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listWorkersByLead: vi.fn(),
  listWorkersByLeads: vi.fn(),
  getCollaborationSettings: vi.fn(),
  subscribeOrcaWorkerChanged: vi.fn(() => () => {}),
}));

vi.mock('@/lib/makerTransport', () => ({
  isRemoteSessionSticky: () => false,
  orcaWorkflowsFor: (leadSessionId: string) => ({
    listWorkersByLead: (...args: unknown[]) => mocks.listWorkersByLead(leadSessionId, ...args),
    getCollaborationSettings: () => mocks.getCollaborationSettings(leadSessionId),
  }),
  orcaWorkflowsForDevice: (deviceId: string) => ({
    listWorkersByLead: (...args: unknown[]) => mocks.listWorkersByLead(deviceId, ...args),
    getCollaborationSettings: () => mocks.getCollaborationSettings(deviceId),
  }),
  subscribeOrcaWorkerChanged: mocks.subscribeOrcaWorkerChanged,
}));

import type { Session } from '@/lib/ccAgent.types';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { useSessionDisplayRunningState } from '../useSessionDisplayRunningState';
import { clearWorkersCache } from '../useWorkers';
import { __setWorkerProjectionCoalesceMsForTest } from '../workerProjectionStore';

describe('useSessionDisplayRunningState remote execution workers', () => {
  beforeEach(() => {
    clearWorkersCache();
    clearRemoteSessionActivity();
    vi.clearAllMocks();
    __setWorkerProjectionCoalesceMsForTest(0);
    mocks.getCollaborationSettings.mockResolvedValue({ workerSoftLimit: 3, workerHardLimit: 6 });
    mocks.listWorkersByLeads.mockResolvedValue({
      'local-lead': [
        {
          id: 'worker-remote',
          sessionId: 'local-shadow-worker',
          role: 'developer',
          label: null,
          status: 'running',
          focused: false,
          idleSince: null,
          executionDevice: {
            deviceId: 'exec-win',
            remoteSessionId: 'remote-worker-session',
            deviceName: 'Win',
            reachable: true,
            workingDir: '/repo',
          },
          session: { agentKind: 'codex', model: 'gpt-5.4', effort: 'high' },
        },
      ],
    });
    (window as unknown as {
      electronAPI: { localDb: { orcaWorkflows: { listWorkersByLeads: typeof mocks.listWorkersByLeads } } };
    }).electronAPI = {
      localDb: { orcaWorkflows: { listWorkersByLeads: mocks.listWorkersByLeads } },
    };
  });

  afterEach(() => {
    clearWorkersCache();
    clearRemoteSessionActivity();
  });

  it('promotes a local Orca Lead into displayRunningSessionIds while its remote-execution Worker is running', async () => {
    const lead = { id: 'local-lead', status: 'active', orcaRole: 'lead' } as Session;
    const empty = new Set<string>();
    const { result } = renderHook(() => useSessionDisplayRunningState([lead], empty));

    await waitFor(() => {
      expect(mocks.listWorkersByLeads).toHaveBeenCalledWith(['local-lead']);
    });
    expect(result.current.displayRunningSessionIds.has('local-lead')).toBe(false);

    act(() => {
      applyRemoteSessionActivity('exec-win', {
        sessionId: 'remote-worker-session',
        phase: 'running',
        attention: false,
      });
    });
    await waitFor(() => {
      expect(result.current.displayRunningSessionIds.has('local-lead')).toBe(true);
    });
    expect(result.current.effectiveRunningSessionIds.has('local-lead')).toBe(true);

    act(() => {
      applyRemoteSessionActivity('exec-win', {
        sessionId: 'remote-worker-session',
        phase: 'completed',
        attention: false,
      });
    });
    expect(result.current.displayRunningSessionIds.has('local-lead')).toBe(false);
    expect(result.current.effectiveRunningSessionIds.has('local-lead')).toBe(false);
  });
});
