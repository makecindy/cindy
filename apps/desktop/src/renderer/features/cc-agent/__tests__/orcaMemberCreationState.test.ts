import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearWorkerProjectionStore } from '../hooks/workerProjectionStore';
import { createOrcaMemberCreationQueue } from '../orcaMemberCreationQueue';
import { readOrcaActiveTeamCreationState, readOrcaCreationRoster } from '../orcaMemberCreationState';

const leadSessionId = 'lead-1';
const active = { id: 'team-active', leadSessionId, status: 'active' };
const finished = { id: 'team-history', leadSessionId, status: 'completed' };
const activeWorker = {
  id: 'worker-server-id',
  sessionId: 'worker-session',
  leadSessionId,
  teamId: active.id,
  label: 'tester',
  status: 'idle',
};

function stubIpc() {
  const listWorkersByLead = vi.fn().mockResolvedValue([activeWorker]);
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
    expect(ipc.getByWorkerSession).not.toHaveBeenCalled();
    expect(ipc.getByLeadSession).not.toHaveBeenCalled();
  });

  it.each(['roster', 'settings', 'team', 'lead'] as const)('rejects unconfirmed %s data instead of guessing capacity or identity', async (part) => {
    const ipc = stubIpc();
    if (part === 'roster') ipc.listWorkersByLead.mockRejectedValueOnce(new Error('offline'));
    if (part === 'settings') ipc.getCollaborationSettings.mockResolvedValueOnce({ workerSoftLimit: 5 });
    if (part === 'team') ipc.listWorkersByLead.mockResolvedValueOnce([activeWorker, { ...activeWorker, id: 'another-worker', teamId: 'replacement-team' }]);
    if (part === 'lead') ipc.listWorkersByLead.mockResolvedValueOnce([{ ...activeWorker, leadSessionId: 'another-lead' }]);

    await expect(readState()).resolves.toBeNull();
  });

  it('automatically reconciles an uncertain append from the roster without reading settings or team records again', async () => {
    const ipc = stubIpc();
    ipc.getCollaborationSettings.mockResolvedValueOnce({ workerHardLimit: 2 }).mockRejectedValue(new Error('settings offline'));
    ipc.listWorkersByLead.mockResolvedValueOnce([activeWorker]).mockResolvedValueOnce([
      activeWorker,
      { ...activeWorker, id: 'candidate-worker', sessionId: 'candidate-session', label: 'tester-2' },
    ]);
    const append = vi.fn().mockResolvedValue({
      status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('reply lost') },
    });
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: active.id,
      leadSessionId,
      members: [{ id: 'row-1', form: { role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '' } }],
      append,
    });
    const pending = queue.start();
    await vi.runAllTimersAsync();

    const result = await pending;
    expect(result.members[0].progress).toMatchObject({ status: 'uncertain' });
    expect(result.reconciliation).toMatchObject([{ memberId: 'row-1', worker: { workerId: 'candidate-worker' } }]);
    expect(append).toHaveBeenCalledTimes(1);
    expect(ipc.listWorkersByLead).toHaveBeenCalledTimes(2);
    expect(ipc.getCollaborationSettings).toHaveBeenCalledTimes(1);
    expect(ipc.getByWorkerSession).not.toHaveBeenCalled();
    expect(ipc.getByLeadSession).not.toHaveBeenCalled();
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

  it('can confirm an active team with an empty roster without loading settings', async () => {
    const ipc = stubIpc();
    ipc.listWorkersByLead.mockResolvedValue([]);
    ipc.getByLeadSession.mockResolvedValue(active);

    const roster = readOrcaCreationRoster(leadSessionId, null, { confirmEmptyTeam: true });
    await vi.runAllTimersAsync();

    await expect(roster).resolves.toEqual({ teamId: active.id, workers: [] });
    expect(ipc.listWorkersByLead).toHaveBeenCalledExactlyOnceWith(leadSessionId);
    expect(ipc.getByLeadSession).toHaveBeenCalledExactlyOnceWith(leadSessionId);
    expect(ipc.getCollaborationSettings).not.toHaveBeenCalled();
  });

  it.each(['supported', 'missing'] as const)('appends to an empty active team only when the Host confirms its identity (%s)', async capability => {
    const ipc = stubIpc();
    ipc.listWorkersByLead.mockResolvedValue([]);
    if (capability === 'supported') ipc.getByLeadSession.mockResolvedValue(active);
    else ipc.getByLeadSession.mockRejectedValue(new Error(
      '[UNSUPPORTED_CAPABILITY] Capability local-db:orca-workflows:get-by-lead is not supported in host client mode',
    ));
    const append = vi.fn().mockResolvedValue({
      status: 'created', leadSessionId, workerId: 'worker-new', workerSessionId: 'worker-session-new', label: 'tester',
      dispatched: false,
    });
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: active.id,
      leadSessionId,
      members: [{ id: 'row-1', form: { role: 'tester', agent: 'codex', model: 'gpt-5.4', providerId: null, initialTask: '' } }],
      append,
    });
    const pending = queue.start();
    await vi.runAllTimersAsync();

    const row = (await pending).members[0].progress;
    if (capability === 'supported') {
      expect(row).toMatchObject({ status: 'created', leadSessionId });
      expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId }));
    } else {
      expect(row).toEqual({ status: 'not-started', reason: 'state-unavailable' });
      expect(append).not.toHaveBeenCalled();
    }
    expect(ipc.getByLeadSession).toHaveBeenCalledExactlyOnceWith(leadSessionId);
  });
});
