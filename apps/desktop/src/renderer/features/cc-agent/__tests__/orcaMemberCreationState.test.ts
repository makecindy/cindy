import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearWorkerProjectionStore } from '../hooks/workerProjectionStore';
import { createOrcaMemberCreationQueue } from '../orcaMemberCreationQueue';
import { readOrcaActiveTeamCreationState } from '../orcaMemberCreationState';

const leadSessionId = 'lead-1';
const active = { id: 'team-active', leadSessionId, status: 'active' };
const finished = { id: 'team-history', leadSessionId, status: 'completed' };

function stubIpc() {
  const listWorkersByLead = vi.fn().mockResolvedValue([{
    id: 'worker-server-id',
    sessionId: 'worker-session',
    teamId: active.id,
    label: 'tester',
    status: 'idle',
  }]);
  const getCollaborationSettings = vi.fn().mockResolvedValue({ workerHardLimit: 1 });
  const getByLeadSession = vi.fn().mockResolvedValue(finished);
  const getByWorkerSession = vi.fn().mockResolvedValue(active);
  const getSession = vi.fn().mockResolvedValue({ id: leadSessionId, status: 'active', orcaRole: null });
  vi.stubGlobal('window', {
    setTimeout,
    clearTimeout,
    electronAPI: {
      localDb: {
        sessions: { get: getSession },
        orcaWorkflows: { listWorkersByLead, getCollaborationSettings, getByLeadSession, getByWorkerSession },
      },
    },
  });
  return { listWorkersByLead, getCollaborationSettings, getByLeadSession, getByWorkerSession, getSession };
}

async function readState() {
  const pending = readOrcaActiveTeamCreationState(leadSessionId);
  await vi.runAllTimersAsync();
  return pending;
}

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  clearWorkerProjectionStore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('reading the current Lead state for Orca creation', () => {
  it('uses the host limit and the active team attached to the roster in the production queue', async () => {
    const ipc = stubIpc();
    const append = vi.fn();
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: active.id,
      leadSessionId,
      members: [{
        id: 'row-1',
        form: { role: 'reviewer', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '' },
      }],
      append,
    });
    const pending = queue.start();
    await vi.runAllTimersAsync();

    expect((await pending).members[0].progress).toEqual({ status: 'not-started', reason: 'capacity' });
    expect(append).not.toHaveBeenCalled();
    expect(ipc.listWorkersByLead).toHaveBeenCalledExactlyOnceWith(leadSessionId);
    expect(ipc.getCollaborationSettings).toHaveBeenCalledTimes(1);
    expect(ipc.getByWorkerSession).toHaveBeenCalledExactlyOnceWith('worker-session');
    expect(ipc.getByLeadSession).not.toHaveBeenCalled();
  });

  it.each(['roster', 'settings', 'team'] as const)('rejects unconfirmed %s data instead of guessing capacity or identity', async (part) => {
    const ipc = stubIpc();
    if (part === 'roster') ipc.listWorkersByLead.mockRejectedValueOnce(new Error('offline'));
    if (part === 'settings') ipc.getCollaborationSettings.mockResolvedValueOnce({ workerSoftLimit: 5 });
    if (part === 'team') ipc.getByWorkerSession.mockResolvedValueOnce({ ...active, id: 'replacement-team' });

    await expect(readState()).resolves.toBeNull();
  });

  it('does not read the local roster when the queue was bound to a different computer', async () => {
    const ipc = stubIpc();
    await expect(readOrcaActiveTeamCreationState(leadSessionId, 'another-computer')).resolves.toBeNull();
    expect(ipc.listWorkersByLead).not.toHaveBeenCalled();
    expect(ipc.getCollaborationSettings).not.toHaveBeenCalled();
  });

  it('distinguishes an ended team from an empty but unverified active team', async () => {
    const ipc = stubIpc();
    ipc.listWorkersByLead.mockResolvedValue([]);

    await expect(readState()).resolves.toEqual({ teamId: null, hardLimit: 1, workers: [] });
    ipc.getSession.mockResolvedValueOnce({ id: leadSessionId, status: 'active', orcaRole: 'lead' });
    await expect(readState()).resolves.toBeNull();
    expect(ipc.getByLeadSession).toHaveBeenCalledTimes(2);
    expect(ipc.getByWorkerSession).not.toHaveBeenCalled();
  });
});
