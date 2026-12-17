import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { i18n } from '@/i18n';
import { readWorkerCreationPrefs, readWorkerRolePrefs, workerPermissionOverride } from '@/state/workerCreationPrefs';
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import { dispatchDeferredUiAssignment } from '../deferredUiAssignment';
import { readNewTaskTeamDraft } from '../newTaskTeamDraft';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from '../orcaMemberCreation';
import { createOrcaMemberCreationQueue, type OrcaActiveTeamCreationState, type OrcaMemberCreationQueueSnapshot } from '../orcaMemberCreationQueue';
import { getTeamEnableDisplay, isTeamEnableRunBlocking, orcaTeamEnableRuns } from '../orcaTeamEnableRun';
import * as creationState from '../orcaMemberCreationState';
import type { WorkerInfo } from '../hooks/workerProjectionStore';
import { getWorkerDisplayOrder, parseWorkerOrder, workerOrderKey, writeWorkerOrder } from '../lib/workerOrderStore';
import { startNewTaskTeam } from '../startNewTaskTeam';
import { createWorkerDraft, type CreateWorkerForm } from '../workerFormDraft';
import type { WorkerTeamDraft } from '../workerTeamDraft';

const form: CreateWorkerForm = {
  role: 'reviewer', agent: 'codex', model: 'gpt-5.5', providerId: null, initialTask: '',
};
const members = [{ id: 'first', form, displayName: 'Reviewer 1' }, { id: 'next', form, displayName: 'Reviewer 2' }];
const draft: WorkerTeamDraft = { members: [], pinnedDevices: [], customRoles: [] };
const noTeam: OrcaActiveTeamCreationState = { teamId: null, hardLimit: 5, workers: [] };
const viewId = 'test-view';

function firstCreated(leadSessionId: string): Extract<OrcaMemberCreationResult, { status: 'created' }> {
  return {
    status: 'created', leadSessionId, workerId: 'first-worker', workerSessionId: 'first-session',
    label: 'reviewer', dispatched: true,
  };
}

function teamWithFirst(): OrcaActiveTeamCreationState {
  return {
    teamId: 'old-team', hardLimit: 5,
    workers: [{ workerId: 'first-worker', sessionId: 'first-session', label: 'reviewer', status: 'idle' }],
  };
}

function hostCreation() {
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
  vi.spyOn(creationState, 'readOrcaCreationRoster').mockResolvedValue(null);
  const createWorker = vi.fn(async () => ({
    workerId: 'next-worker', workerSessionId: 'next-session', dispatched: false,
  }));
  vi.stubGlobal('window', { electronAPI: { localDb: { orcaWorkflows: { createWorker } } } });
  return createWorker;
}

function workerOrderStorage(leadSessionId: string) {
  const storage = new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => storage.set(key, value));
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem };
  vi.stubGlobal('localStorage', localStorage);
  Object.assign(window, { dispatchEvent: vi.fn(), localStorage });
  const key = workerOrderKey({ leadSessionId, dataOwnerId: null });
  return { setItem, key, read: () => parseWorkerOrder(localStorage.getItem(key)) };
}

function orderWorker(workerId: string, day: number): WorkerInfo {
  return {
    workerId, createdAt: new Date(Date.UTC(2026, 11, day)).toISOString(),
    sessionId: workerId, role: 'reviewer', agent: 'codex', status: 'idle',
    effort: null, label: null, focused: false, idleSince: null,
  };
}

afterEach(() => {
  setDataOwnerGeneration(null);
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Team member display effort', () => {
  const leadSessionId = 'display-effort-lead';
  const receipt = firstCreated(leadSessionId);

  function displayMember(memberForm: CreateWorkerForm, workers: readonly WorkerInfo[] = []) {
    const member = { ...members[0], form: memberForm };
    const request = async () => receipt;
    const queue = createOrcaMemberCreationQueue({ leadSessionId, members: [member], enableFirst: request, append: request });
    const snapshot: OrcaMemberCreationQueueSnapshot = {
      status: 'finished', leadSessionId, reconciliation: null,
      members: [{ id: member.id, label: receipt.label, progress: receipt }],
    };
    return getTeamEnableDisplay({
      id: 'display-effort-run', sourceSessionId: leadSessionId, members: [member], queue, draft,
    }, snapshot, i18n.t, workers).members[0];
  }

  it('shows the effort selected for a direct model', () => {
    const worker = { ...orderWorker(receipt.workerId, 1), effort: 'low' };
    expect(displayMember({ ...form, effort: 'high' }, [worker]).effort).toBe('high');
  });

  it('shows the loaded Worker effort for a route instead of the form effort', () => {
    const worker = { ...orderWorker(receipt.workerId, 1), model: 'gpt-5.5', effort: 'low' };
    expect(displayMember({ ...form, modelGroup: 'fixture-route', effort: 'high' }, [worker]).effort).toBe('low');
  });

  it('omits the effort for a route until the created Worker projection arrives', () => {
    expect(displayMember({ ...form, modelGroup: 'fixture-route', effort: 'high' }).effort).toBeUndefined();
  });

  it('omits the effort when a companion follows its default model', () => {
    expect(displayMember({ ...form, botId: 'fixture-companion', model: '', effort: 'high' }).effort).toBeUndefined();
  });

  it('shows the effort selected for a plugin engine model', () => {
    expect(displayMember({ ...form, agent: 'acp', model: 'fixture-plugin-model', effort: 'high' }).effort).toBe('high');
  });
});

describe('Orca team enable progress', () => {
  it.each([true, false])('attempts to save a new team in panel order once when storage succeeds: %s', async storageAvailable => {
    hostCreation();
    const leadSessionId = 'new-team-order';
    const { read, setItem } = workerOrderStorage(leadSessionId);
    const logToMain = vi.fn();
    if (!storageAvailable) setItem.mockImplementationOnce(() => { throw new Error('Storage unavailable'); });
    Object.assign(window.electronAPI, { logToMain, maker: { enableOrca: vi.fn(async () => firstCreated(leadSessionId)) } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState')
      .mockResolvedValueOnce(noTeam).mockResolvedValue(teamWithFirst());
    const roster = vi.spyOn(creationState, 'readOrcaCreationRoster').mockResolvedValue({
      teamId: 'old-team', workers: [orderWorker('next-worker', 2), orderWorker('first-worker', 1)],
    });

    await startNewTaskTeam(leadSessionId, { version: 1, draft, members }, 'First note to Lead');
    const completed = await orcaTeamEnableRuns.getSnapshot().runs[0].queue.start();

    await vi.waitFor(() => expect(setItem).toHaveBeenCalledOnce());
    expect(completed.members.map(({ progress }) => progress.status)).toEqual(['created', 'created']);
    expect(roster).toHaveBeenCalledExactlyOnceWith(leadSessionId, null);
    expect(read()).toEqual(storageAvailable ? ['first-worker', 'next-worker'] : []);
    expect(logToMain.mock.calls.filter(([level, scope]) => level === 'warn' && scope === 'orcaTeamEnableRun'))
      .toHaveLength(storageAvailable ? 0 : 1);
  });

  it('finishes team creation and only logs a warning when the roster read rejects', async () => {
    hostCreation();
    const leadSessionId = 'unreadable-team-order-roster';
    const { setItem } = workerOrderStorage(leadSessionId);
    const logToMain = vi.fn();
    Object.assign(window.electronAPI, { logToMain, maker: { enableOrca: vi.fn(async () => firstCreated(leadSessionId)) } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState')
      .mockResolvedValueOnce(noTeam).mockResolvedValue(teamWithFirst());
    const roster = Promise.withResolvers<Awaited<ReturnType<typeof creationState.readOrcaCreationRoster>>>();
    const readRoster = vi.spyOn(creationState, 'readOrcaCreationRoster').mockReturnValue(roster.promise);

    await startNewTaskTeam(leadSessionId, { version: 1, draft, members }, 'First note to Lead');
    const completed = await orcaTeamEnableRuns.getSnapshot().runs[0].queue.start();
    expect(completed.status).toBe('finished');
    expect(completed.members.map(({ progress }) => progress.status)).toEqual(['created', 'created']);
    expect(readRoster).toHaveBeenCalledExactlyOnceWith(leadSessionId, null);
    roster.reject(new Error('Roster read failed'));

    await vi.waitFor(() => expect(logToMain).toHaveBeenCalledExactlyOnceWith(
      'warn', 'orcaTeamEnableRun', 'Could not save the created team Worker order',
    ));
    expect(setItem).not.toHaveBeenCalled();
  });

  it('keeps a manual reorder made while the completed team is waiting for its roster', async () => {
    hostCreation();
    const leadSessionId = 'team-order-after-drag';
    const { key, read, setItem } = workerOrderStorage(leadSessionId);
    Object.assign(window.electronAPI, { maker: { enableOrca: vi.fn(async () => firstCreated(leadSessionId)) } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState')
      .mockResolvedValueOnce(noTeam).mockResolvedValue(teamWithFirst());
    const roster = Promise.withResolvers<Awaited<ReturnType<typeof creationState.readOrcaCreationRoster>>>();
    const readRoster = vi.spyOn(creationState, 'readOrcaCreationRoster').mockReturnValue(roster.promise);

    await startNewTaskTeam(leadSessionId, { version: 1, draft, members }, 'First note to Lead');
    const completed = await orcaTeamEnableRuns.getSnapshot().runs[0].queue.start();
    expect(completed.status).toBe('finished');
    expect(readRoster).toHaveBeenCalledExactlyOnceWith(leadSessionId, null);
    const manualOrder = ['next-worker', 'first-worker'];
    expect(writeWorkerOrder(key, manualOrder, new Set(manualOrder))).toBe(true);
    roster.resolve({
      teamId: 'old-team', workers: [orderWorker('next-worker', 2), orderWorker('first-worker', 1)],
    });
    await roster.promise;

    expect(read()).toEqual(manualOrder);
    expect(setItem).toHaveBeenCalledOnce();
  });

  it.each(['local', 'remote'] as const)('prepends successful additions in panel order when %s finishes first, without reordering retries', async first => {
    hostCreation();
    const leadSessionId = 'appended-team-order';
    const { read, setItem, key } = workerOrderStorage(leadSessionId);
    setItem(key, JSON.stringify(['first-worker', 'recent-worker']));
    setItem.mockClear();
    const older = orderWorker('first-worker', 1);
    const recent = orderWorker('recent-worker', 2);
    const local = orderWorker('local', 5);
    const remote = orderWorker('remote', 4);
    const otherRemote = orderWorker('other-remote', 3);
    const fullRoster = [local, remote, otherRemote, recent, older];
    const roster = vi.spyOn(creationState, 'readOrcaCreationRoster').mockResolvedValue({
      teamId: 'old-team', workers: fullRoster,
    });
    const planned = [
      { id: 'remote', deviceId: 'remote-device' },
      { id: 'local', deviceId: null },
      { id: 'failed', deviceId: null },
      { id: 'other-remote', deviceId: 'other-device' },
    ];
    const appendTeam = { id: 'old-team', existingMembers: [] };
    const receipts = planned.map(() => Promise.withResolvers<OrcaMemberCreationResult>());
    const created = (workerId: string): OrcaMemberCreationResult => ({
      ...firstCreated(leadSessionId), workerId, workerSessionId: workerId,
    });
    const append = vi.fn()
      .mockImplementationOnce(() => receipts[0].promise)
      .mockImplementationOnce(() => receipts[1].promise)
      .mockImplementationOnce(() => receipts[2].promise)
      .mockImplementationOnce(() => receipts[3].promise)
      .mockResolvedValue(created('retried'));
    const run = orcaTeamEnableRuns.start({
      leadSessionId, expectedTeamId: appendTeam.id, translate: key => key, append,
      readActiveTeamState: async () => ({ teamId: appendTeam.id, hardLimit: 8, workers: [older, recent] }),
      members: planned.map(({ id, deviceId }) => ({
        id, displayName: id, form: { ...form, executionDeviceId: deviceId ?? undefined },
      })),
    }, {
      ...draft,
      members: planned.map(({ id, deviceId }) => ({
        id, values: { ...createWorkerDraft(false), executionDeviceId: deviceId },
      })),
    }, undefined, {
      viewId, appendTeam,
      canvas: {
        lead: { name: 'Lead' }, members: {},
        devices: ['other-device', 'remote-device'].map(deviceId => ({
          deviceId, name: deviceId, platform: null, online: true, supported: true,
        })),
      },
    })!;
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(4));
    const firstIndex = first === 'local' ? 1 : 0;
    receipts[firstIndex].resolve(created(first));
    await vi.waitFor(() => expect(run.queue.getSnapshot().members[firstIndex].progress.status).toBe('created'));
    expect(roster).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    receipts[1 - firstIndex].resolve(created(first === 'local' ? 'remote' : 'local'));
    receipts[2].resolve({ status: 'not-created', leadSessionId, error: { code: 'BUSY', cause: new Error('Host busy') } });
    receipts[3].resolve(created('other-remote'));
    await run.queue.start();

    const expected = ['local', 'other-remote', 'remote', 'first-worker', 'recent-worker'];
    await vi.waitFor(() => expect(read()).toEqual(expected));
    const retried = await run.queue.retry(['failed']);
    expect(retried.members[2].progress).toMatchObject({ status: 'created', workerId: 'retried' });
    expect(roster).toHaveBeenCalledOnce();
    expect(setItem).toHaveBeenCalledOnce();
    expect(getWorkerDisplayOrder([orderWorker('retried', 6), ...fullRoster], read()).map(({ workerId }) => workerId))
      .toEqual(['retried', ...expected]);
  });

  it('leaves the display order alone when the queue creates a single Worker', async () => {
    hostCreation();
    const leadSessionId = 'single-worker-order';
    const { setItem } = workerOrderStorage(leadSessionId);
    const roster = vi.spyOn(creationState, 'readOrcaCreationRoster');
    const appendTeam = { id: 'old-team', existingMembers: [] };
    const run = orcaTeamEnableRuns.start({
      leadSessionId, expectedTeamId: appendTeam.id, single: true, translate: key => key,
      members: members.slice(0, 1), readActiveTeamState: async () => teamWithFirst(),
      append: async () => ({ ...firstCreated(leadSessionId), workerId: 'single-worker' }),
    }, draft, undefined, { appendTeam })!;

    const completed = await run.queue.start();
    expect(completed.members[0].progress).toMatchObject({ status: 'created', workerId: 'single-worker' });
    expect(roster).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  it('remembers the last confirmed permission in receipt order when starting a saved team', async () => {
    const createWorker = hostCreation();
    const leadId = 'new-task-saved-permissions';
    const owner = 'saved-team-owner';
    setDataOwnerGeneration(owner);
    const storage = new Map<string, string>();
    Object.assign(window, {
      localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
      dispatchEvent: vi.fn(),
    });
    Object.assign(window.electronAPI, {
      workerPrefsOwnerScopeKey: dataOwnerStorageKey,
      maker: { enableOrca: vi.fn(async () => firstCreated(leadId)) },
    });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState')
      .mockResolvedValueOnce(noTeam)
      .mockResolvedValue(teamWithFirst());
    const tester = Promise.withResolvers<Awaited<ReturnType<typeof createWorker>>>();
    const developer = Promise.withResolvers<Awaited<ReturnType<typeof createWorker>>>();
    createWorker.mockImplementationOnce(() => tester.promise).mockImplementationOnce(() => developer.promise);
    const planned = [
      { id: 'first', form: { ...form, workerPermissionMode: 'auto', modelGroup: 'src:luna', routeTaskEffort: 'low' } },
      { id: 'tester', form: { ...form, role: 'tester', workerPermissionMode: 'bypassPermissions', modelGroup: 'coding', routeTaskEffort: 'medium' } },
      { id: 'developer', form: { ...form, role: 'developer', workerPermissionMode: 'auto', modelGroup: 'coding', routeTaskEffort: null,
        executionDeviceId: 'team-computer' } },
    ];
    const team = readNewTaskTeamDraft(JSON.parse(JSON.stringify({
      version: 1, members: planned, draft: {
        ...draft, members: planned.map(({ id, form }) => ({ id, values: { ...createWorkerDraft(false), selectedRole: form.role } })),
      },
    })))!;
    expect(workerPermissionOverride(readWorkerCreationPrefs(), owner)).toBeNull();
    await startNewTaskTeam(leadId, team, 'First note to Lead');
    await vi.waitFor(() => expect(createWorker).toHaveBeenCalledTimes(2));
    expect(window.electronAPI.maker.enableOrca).toHaveBeenCalledWith(leadId,
      expect.objectContaining({ modelGroup: 'src:luna', routeTaskEffort: 'low' }));
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ modelGroup: 'coding', routeTaskEffort: 'medium' }));
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({
      modelGroup: 'coding', routeTaskEffort: null, executionDeviceId: 'team-computer',
    }));
    expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory).toEqual({ reviewer: { permission: 'auto' } });
    developer.resolve({ workerId: 'developer', workerSessionId: 'developer-session', dispatched: false });
    await vi.waitFor(() => expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory.developer?.permission).toBe('auto'));
    tester.resolve({ workerId: 'tester', workerSessionId: 'tester-session', dispatched: false });
    await orcaTeamEnableRuns.getSnapshot().runs[0].queue.start();
    const saved = readWorkerCreationPrefs();
    expect(readWorkerRolePrefs(saved, owner).memory).toEqual({
      reviewer: { permission: 'auto' }, tester: { permission: 'bypassPermissions' }, developer: { permission: 'auto' },
    });
    expect(workerPermissionOverride(saved, owner)).toBe('bypassPermissions');
  });

  it('uses the first Worker to enable a new task, then appends through the existing queue', async () => {
    const createWorker = hostCreation();
    const leadId = 'new-task';
    const enableOrca = vi.fn(async () => firstCreated(leadId));
    Object.assign(window.electronAPI, { maker: { enableOrca } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState')
      .mockResolvedValueOnce(noTeam)
      .mockResolvedValue(teamWithFirst());

    const team = { version: 1 as const, draft, members };
    const first = await startNewTaskTeam(leadId, team, 'First note to Lead');
    const run = orcaTeamEnableRuns.getSnapshot().runs[0];

    expect(first).toMatchObject({ workerSessionId: 'first-session' });
    expect(enableOrca).toHaveBeenCalledExactlyOnceWith(leadId, expect.objectContaining({ role: 'reviewer' }));
    expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
    orcaTeamEnableRuns.presentNewTaskRun(leadId, viewId);
    expect(orcaTeamEnableRuns.getSnapshot().viewing?.run).toBe(run);
    expect(orcaTeamEnableRuns.hasSentLeadInput(run)).toBe(false);
    orcaTeamEnableRuns.captureLeadInputAcceptance(leadId)!();
    expect(orcaTeamEnableRuns.hasSentLeadInput(run)).toBe(true);
    await run.queue.start();
    expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId: leadId }));
    orcaTeamEnableRuns.background(viewId);
    orcaTeamEnableRuns.presentNewTaskRun(leadId, viewId);
    expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
  });

  it('dispatches the first Worker task exactly once when a retry succeeds after Lead acceptance', async () => {
    hostCreation();
    const leadId = 'new-task-retry';
    const enableOrca = vi.fn()
      .mockRejectedValueOnce(new Error('[INVALID_PARAMS] Worker model unavailable'))
      .mockResolvedValueOnce({ ...firstCreated(leadId), dispatched: false, uiAssignmentSnapshotBeforeMs: 55 });
    const assignmentReceipt = Promise.withResolvers<{ ok: true }>();
    const dispatchOrcaUiAssignment = vi.fn(() => assignmentReceipt.promise);
    Object.assign(window.electronAPI, { maker: { enableOrca, dispatchOrcaUiAssignment } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState').mockResolvedValue(noTeam);
    const team = {
      version: 1 as const,
      draft,
      members: [{ id: 'first', form: { ...form, initialTask: 'Review the changes' } }],
    };

    expect(await startNewTaskTeam(leadId, team, 'First note to Lead')).toBeUndefined();
    const run = orcaTeamEnableRuns.getSnapshot().runs.find(item => item.sourceSessionId === leadId)!;
    await run.queue.start();
    expect(run.queue.getSnapshot().members[0].progress.status).toBe('not-created');
    orcaTeamEnableRuns.captureLeadInputAcceptance(leadId)!();
    expect(dispatchOrcaUiAssignment).not.toHaveBeenCalled();

    await run.queue.retry(['first']);
    await run.queue.retry(['first']);
    expect(enableOrca).toHaveBeenCalledTimes(2);
    expect(enableOrca).toHaveBeenLastCalledWith(leadId, expect.objectContaining({ deferDelegateTask: true }));
    expect(dispatchOrcaUiAssignment).toHaveBeenCalledExactlyOnceWith(
      leadId, 'first-session', 'Review the changes', 55, false,
    );
    expect(orcaTeamEnableRuns.hasConfirmedFirstAssignment(run)).toBe(false);
    const inFlight = dispatchDeferredUiAssignment(leadId, undefined);
    assignmentReceipt.resolve({ ok: true });
    await inFlight;
    expect(orcaTeamEnableRuns.hasConfirmedFirstAssignment(run)).toBe(true);
    expect(dispatchOrcaUiAssignment).toHaveBeenCalledOnce();
  });

  it('keeps the first assignment unconfirmed when the deferred request returns without a receipt', async () => {
    hostCreation();
    const leadId = 'new-task-unconfirmed-assignment';
    const receipt = Promise.withResolvers<undefined>();
    const dispatchOrcaUiAssignment = vi.fn(() => receipt.promise);
    const enableOrca = vi.fn(async () => ({ ...firstCreated(leadId), dispatched: false, uiAssignmentSnapshotBeforeMs: 55 }));
    Object.assign(window.electronAPI, { maker: { enableOrca, dispatchOrcaUiAssignment } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState').mockResolvedValue(noTeam);
    await dispatchDeferredUiAssignment(leadId, undefined);
    expect(dispatchOrcaUiAssignment).not.toHaveBeenCalled();
    await startNewTaskTeam(leadId, {
      version: 1, draft, members: [{ id: 'first', form: { ...form, initialTask: 'Review the changes' } }],
    }, 'First note to Lead');
    const run = orcaTeamEnableRuns.getSnapshot().runs.find(item => item.sourceSessionId === leadId)!;

    expect(orcaTeamEnableRuns.hasConfirmedFirstAssignment(run)).toBe(false);

    orcaTeamEnableRuns.captureLeadInputAcceptance(leadId)!();
    const inFlight = dispatchDeferredUiAssignment(leadId, undefined);
    receipt.resolve(undefined);
    await inFlight;
    expect(dispatchOrcaUiAssignment).toHaveBeenCalledOnce();
    expect(orcaTeamEnableRuns.hasConfirmedFirstAssignment(run)).toBe(false);
  });

  it('dispatches the assignment when the Lead acceptance outlasts its finished progress panel', async () => {
    hostCreation();
    const leadId = 'new-task-dismiss';
    const enableOrca = vi.fn(async () => ({ ...firstCreated(leadId), dispatched: false, uiAssignmentSnapshotBeforeMs: 55 }));
    const dispatchOrcaUiAssignment = vi.fn(async () => {});
    Object.assign(window.electronAPI, { maker: { enableOrca, dispatchOrcaUiAssignment } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState').mockResolvedValue(noTeam);
    await startNewTaskTeam(leadId, {
      version: 1, draft, members: [{ id: 'first', form: { ...form, initialTask: 'Review the changes' } }],
    }, 'First note to Lead');
    const run = orcaTeamEnableRuns.getSnapshot().runs.find(item => item.sourceSessionId === leadId)!;
    const acceptLeadInput = orcaTeamEnableRuns.captureLeadInputAcceptance(leadId)!;
    await run.queue.start();
    orcaTeamEnableRuns.presentNewTaskRun(leadId, viewId);
    await orcaTeamEnableRuns.complete(run, viewId);
    expect(orcaTeamEnableRuns.getSnapshot().viewing).toBeNull();
    expect(orcaTeamEnableRuns.findChatCardRun(leadId, run.id)).toBe(run);
    expect(dispatchOrcaUiAssignment).not.toHaveBeenCalled();

    acceptLeadInput();
    acceptLeadInput();

    expect(dispatchOrcaUiAssignment).toHaveBeenCalledExactlyOnceWith(
      leadId, 'first-session', 'Review the changes', 55, true,
    );
  });

  it('shows an unconfirmed first creation after Lead acceptance and never retries it', async () => {
    const append = hostCreation();
    const leadId = 'new-task-uncertain';
    const enableOrca = vi.fn().mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] creation reply lost'));
    Object.assign(window.electronAPI, { maker: { enableOrca } });
    vi.spyOn(creationState, 'readOrcaActiveTeamCreationState').mockResolvedValue(noTeam);
    vi.spyOn(creationState, 'readOrcaCreationRoster').mockResolvedValue({ teamId: null, workers: [] });

    expect(await startNewTaskTeam(leadId, { version: 1, draft, members }, 'First note to Lead')).toBeUndefined();
    const run = orcaTeamEnableRuns.getSnapshot().runs.find(item => item.sourceSessionId === leadId)!;
    orcaTeamEnableRuns.presentNewTaskRun(leadId, viewId);
    orcaTeamEnableRuns.captureLeadInputAcceptance(leadId)!();
    expect(orcaTeamEnableRuns.getSnapshot().viewing?.run).toBe(run);
    expect(run.queue.getSnapshot().members[0].progress.status).toBe('uncertain');
    expect(orcaTeamEnableRuns.hasSentLeadInput(run)).toBe(true);
    await run.queue.retry(['first']);
    expect(enableOrca).toHaveBeenCalledOnce();
    expect(append).not.toHaveBeenCalled();
  });

  it('retries a rejected member on its original Lead after the same companion creates another team', async () => {
    const createWorker = hostCreation().mockRejectedValueOnce(new Error('[WORKER_LIMIT_HARD_EXCEEDED] No slot'));
    const source = 'companion-source';
    const leadA = 'companion-lead-a';
    const leadB = 'companion-lead-b';
    const readTeamA = vi.fn(async (id: string) => id === source ? noTeam : teamWithFirst());
    const teamA = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId: source, members, enableFirst: async () => firstCreated(leadA),
      append: requestCreateOrcaMember, readActiveTeamState: readTeamA,
    }, draft, vi.fn(), { viewId, createsCompanionLead: true })!;

    const firstAttempt = await teamA.queue.start();
    expect(firstAttempt.members.map(({ progress }) => progress.status)).toEqual(['created', 'not-created']);
    expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId: leadA }));
    expect(teamA.queue.canRetry('next')).toBe(true);

    const teamB = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId: source, members: members.slice(0, 1), enableFirst: async () => firstCreated(leadB),
      append: requestCreateOrcaMember, readActiveTeamState: async () => noTeam,
    }, draft, vi.fn(), { viewId, createsCompanionLead: true })!;
    expect((await teamB.queue.start()).leadSessionId).toBe(leadB);
    createWorker.mockClear();
    readTeamA.mockClear();
    orcaTeamEnableRuns.view(teamA, viewId);

    expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run: teamA, viewId });
    expect(teamA.queue.canRetry('next')).toBe(true);
    const retried = await teamA.queue.retry(['next']);
    expect(readTeamA).toHaveBeenCalledExactlyOnceWith(leadA);
    expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId: leadA }));
    expect(retried.members.map(({ progress }) => progress.status)).toEqual(['created', 'created']);
  });

  it.each([false, true])('releases an append only when the dropped receipt is reconciled (%s)', async found => {
    hostCreation();
    setDataOwnerGeneration('append-reconciliation');
    const leadSessionId = 'remote-lead';
    const appendTeam = { id: 'old-team', existingMembers: [] };
    const roster = teamWithFirst();
    const created = { workerId: 'landed-worker', sessionId: 'landed-session', label: 'reviewer-2', status: 'idle' as const };
    const readRoster = vi.fn()
      .mockResolvedValueOnce({ ...roster, workers: roster.workers })
      .mockResolvedValue({ ...roster, workers: found ? [...roster.workers, created] : roster.workers });
    const append = vi.fn(async (): Promise<OrcaMemberCreationResult> => ({
      status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('Connection dropped before receipt') },
    }));
    const input = {
      translate: (key: string) => key,
      leadSessionId, leadDeviceId: 'remote-device', expectedTeamId: appendTeam.id,
      members: members.slice(0, 1), readActiveTeamState: async () => roster, readRoster, append,
    };
    const run = orcaTeamEnableRuns.start(input, draft, undefined, { viewId, appendTeam })!;
    await run.queue.start();
    expect(append).toHaveBeenCalledOnce();
    expect(run.queue.getSnapshot().members[0].progress.status).toBe('uncertain');
    expect(orcaTeamEnableRuns.start(input, draft, undefined, { viewId, appendTeam })).toBeNull();

    const matches = await run.queue.reconcileUncertain();
    expect(matches).toEqual(found ? [{ memberId: 'first', worker: created }] : []);
    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(!found);
    const nextAppend = vi.fn(async () => firstCreated(leadSessionId));
    const next = orcaTeamEnableRuns.start({ ...input, append: nextAppend }, draft, undefined, { viewId, appendTeam });
    if (found) {
      await next?.queue.start();
      expect(nextAppend).toHaveBeenCalledOnce();
    } else {
      expect(next).toBeNull();
      expect(nextAppend).not.toHaveBeenCalled();
    }
  });

  it.each(['ended', 'replaced'] as const)('keeps an append run on its original team when it is %s', async state => {
    const createWorker = hostCreation();
    const leadSessionId = 'existing-lead';
    const readStarted = Promise.withResolvers<void>();
    const roster = Promise.withResolvers<OrcaActiveTeamCreationState>();
    const appendTeam = { id: 'old-team', existingMembers: [{ id: 'first-worker', name: 'Existing member', executionDeviceId: null }] };
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, members, expectedTeamId: appendTeam.id, append: requestCreateOrcaMember,
      readActiveTeamState: () => {
        readStarted.resolve();
        return roster.promise;
      },
    }, draft, undefined, { viewId, appendTeam })!;
    const finishing = run.queue.start();
    await readStarted.promise;
    if (state === 'ended') orcaTeamEnableRuns.confirmTeamEnd(leadSessionId);
    roster.resolve({ ...teamWithFirst(), teamId: state === 'ended' ? 'old-team' : 'replacement' });

    const result = await finishing;
    expect(createWorker).not.toHaveBeenCalled();
    expect(result.members.map(({ progress }) => progress))
      .toEqual(members.map(() => ({ status: 'not-started', reason: 'team-changed' })));
    expect(run.appendTeam).toBe(appendTeam);
    orcaTeamEnableRuns.background(viewId);
    orcaTeamEnableRuns.view(run, 'chat');
    expect(orcaTeamEnableRuns.getSnapshot().viewing).toEqual({ run, viewId: 'chat' });
  });

  it('does not append after the team ends, even when the old roster arrives after a replacement team exists', async () => {
    const createWorker = hostCreation();
    const readStarted = Promise.withResolvers<void>();
    const roster = Promise.withResolvers<OrcaActiveTeamCreationState>();
    const leadSessionId = 'task-lead';
    const enableFirst = vi.fn(async () => firstCreated(leadSessionId));
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, members, enableFirst, append: requestCreateOrcaMember,
      readActiveTeamState: async () => {
        if (!enableFirst.mock.calls.length) return noTeam;
        readStarted.resolve();
        return roster.promise;
      },
    }, draft, vi.fn(), { viewId })!;
    const finishing = run.queue.start();
    await readStarted.promise;
    orcaTeamEnableRuns.confirmTeamEnd(leadSessionId);
    roster.resolve(teamWithFirst());

    const result = await finishing;
    expect(createWorker).not.toHaveBeenCalled();
    expect(result.members[1].progress).toEqual({ status: 'not-started', reason: 'team-changed' });
    expect(orcaTeamEnableRuns.getSnapshot().runs).toContain(run);
  });

  it.each(['local', 'companion Lead', 'companion source'] as const)(
    'checks the actual Lead when the team ends before the first creation receipt (%s)', async scenario => {
      const createWorker = hostCreation();
      const source = 'source';
      const companion = scenario !== 'local';
      const actualLead = companion ? 'separate-lead' : source;
      const ended = scenario !== 'companion source';
      const firstWrite = Promise.withResolvers<void>();
      const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
      const enableFirst = vi.fn(() => { firstWrite.resolve(); return receipt.promise; });
      const onFirstCreated = vi.fn();
      const run = orcaTeamEnableRuns.start({
        translate: key => key,
        leadSessionId: source, members, enableFirst, append: requestCreateOrcaMember,
        readActiveTeamState: async () => enableFirst.mock.calls.length ? teamWithFirst() : noTeam,
      }, draft, onFirstCreated, { viewId, createsCompanionLead: companion })!;
      const finishing = run.queue.start();
      await firstWrite.promise;
      const confirm = orcaTeamEnableRuns.captureTeamEnd(ended ? actualLead : source);
      confirm();
      const first = firstCreated(actualLead);
      receipt.resolve(first);

      const result = await finishing;
      expect(onFirstCreated).toHaveBeenCalledExactlyOnceWith(first, form, !ended);
      if (ended) {
        expect(createWorker).not.toHaveBeenCalled();
        expect(result.members[1].progress).toEqual({ status: 'not-started', reason: 'team-changed' });
      } else {
        expect(createWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId: actualLead }));
      }
    },
  );

  it.each([
    { scope: 'actual Lead', lead: 'actual', endedLead: 'actual', device: undefined, released: true },
    { scope: 'another device', lead: 'actual', endedLead: 'actual', device: 'other-device', released: false },
    { scope: 'companion source', lead: 'actual', endedLead: 'source', device: undefined, released: false },
    { scope: 'missing Lead in receipt', lead: null, endedLead: 'actual', device: undefined, released: false },
  ])('checks an early companion team end against a lost first receipt ($scope)', async ({ lead, endedLead, device, released }) => {
    const createWorker = hostCreation();
    const firstWrite = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<OrcaMemberCreationResult>();
    const enableFirst = vi.fn(() => { firstWrite.resolve(); return receipt.promise; });
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId: 'source', members, enableFirst, append: requestCreateOrcaMember,
      readActiveTeamState: async () => noTeam,
      readRoster: async () => noTeam,
    }, draft, vi.fn(), { viewId, createsCompanionLead: true })!;
    const finishing = run.queue.start();
    await firstWrite.promise;
    orcaTeamEnableRuns.captureTeamEnd(endedLead, device)();
    receipt.resolve({ status: 'uncertain', leadSessionId: lead, error: { code: 'OTHER', cause: new Error('Lost reply') } });
    await finishing;

    expect(isTeamEnableRunBlocking(run)).toBe(true);
    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(!released);
    expect(orcaTeamEnableRuns.getSnapshot().runs).toContain(run);
    expect(run.queue.getSnapshot().members[0].progress).toMatchObject({ status: 'uncertain', leadSessionId: lead });
    expect(enableFirst).toHaveBeenCalledOnce();
    expect(createWorker).not.toHaveBeenCalled();
  });

  it.each([false, true])('releases a multi-member first-enable run once a later uncertain member is reconciled on the original team (remoteFirstTeam=%s)', async remoteFirstTeam => {
    hostCreation();
    setDataOwnerGeneration(`first-enable-reconcile-${remoteFirstTeam}`);
    vi.spyOn(creationState, 'isOrcaCreationTeamEnded').mockResolvedValue(false);
    const leadSessionId = 'lead-reconcile';
    const leadDeviceId = remoteFirstTeam ? 'remote-device' : undefined;
    if (leadDeviceId) remoteProjectsStore.pinSessionOrigin(leadDeviceId, leadSessionId);
    const roster = teamWithFirst();
    const landed = { workerId: 'landed-2', sessionId: 'session-2', label: 'reviewer-2', status: 'idle' as const };
    const readRoster = vi.fn()
      .mockResolvedValueOnce(roster)
      .mockResolvedValueOnce({ ...roster, teamId: 'other-team', workers: [landed] })
      .mockResolvedValue({ ...roster, workers: [...roster.workers, landed] });
    const enableFirst = vi.fn(async () => firstCreated(leadSessionId));
    const append = vi.fn(async (): Promise<OrcaMemberCreationResult> => ({
      status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('Lost reply') },
    }));
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, leadDeviceId, remoteFirstTeam,
      members, enableFirst, append,
      readActiveTeamState: async () => enableFirst.mock.calls.length ? roster : noTeam,
      readRoster,
    }, draft, vi.fn(), { viewId })!;
    await run.queue.start();
    expect(run.queue.getSnapshot().members.map(({ progress }) => progress.status)).toEqual(['created', 'uncertain']);

    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(true);

    orcaTeamEnableRuns.view(run, viewId);
    expect(await run.queue.reconcileUncertain()).toBeNull();
    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(true);

    orcaTeamEnableRuns.view(run, viewId);
    expect(await run.queue.reconcileUncertain()).toEqual([{ memberId: 'next', worker: landed }]);
    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(false);
    expect(orcaTeamEnableRuns.getSnapshot().runs).toContain(run);

    await run.queue.retry();
    expect(append).toHaveBeenCalledOnce();

    const nextAppend = vi.fn(async () => firstCreated(leadSessionId));
    const appendTeam = { id: roster.teamId!, existingMembers: [] };
    const followUp = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, leadDeviceId, expectedTeamId: appendTeam.id,
      members: members.slice(0, 1), readActiveTeamState: async () => roster, append: nextAppend,
    }, draft, undefined, { viewId, appendTeam });
    expect(followUp).not.toBeNull();
    await followUp?.queue.start();
    expect(nextAppend).toHaveBeenCalledOnce();
  });

  it('re-blocks if a later retried member turns uncertain after an earlier uncertain member was reconciled and released', async () => {
    hostCreation();
    setDataOwnerGeneration('reconcile-then-retry-uncertain');
    vi.spyOn(creationState, 'isOrcaCreationTeamEnded').mockResolvedValue(false);
    const leadSessionId = 'lead-three';
    remoteProjectsStore.pinSessionOrigin('remote-device', leadSessionId);
    const threeMembers = [
      ...members,
      { id: 'third', form, displayName: 'Reviewer 3' },
    ];
    const roster = teamWithFirst();
    const landedSecond = { workerId: 'landed-2', sessionId: 'session-2', label: 'reviewer-2', status: 'idle' as const };
    let currentWorkers = [...roster.workers, landedSecond];
    const readRoster = vi.fn(async () => ({ ...roster, workers: currentWorkers }));
    const enableFirst = vi.fn(async () => firstCreated(leadSessionId));
    const append = vi.fn()
      .mockResolvedValueOnce({
        status: 'uncertain' as const, leadSessionId, error: { code: 'OTHER' as const, cause: new Error('Lost reply 2') },
      })
      .mockResolvedValueOnce({
        status: 'not-created' as const, error: { code: 'OTHER' as const, cause: new Error('Temporary failure 3') },
      })
      .mockResolvedValueOnce({
        status: 'uncertain' as const, leadSessionId, error: { code: 'OTHER' as const, cause: new Error('Lost reply 3') },
      });
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, remoteFirstTeam: true, leadDeviceId: 'remote-device',
      members: threeMembers, enableFirst, append,
      readActiveTeamState: async () => enableFirst.mock.calls.length ? { ...roster, workers: currentWorkers } : noTeam,
      readRoster,
    }, draft, vi.fn(), { viewId })!;
    await run.queue.start();
    expect(run.queue.getSnapshot().members.map(({ progress }) => progress.status)).toEqual(['created', 'uncertain', 'not-created']);

    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(false);

    currentWorkers = [...roster.workers];
    await run.queue.retry();
    expect(append).toHaveBeenCalledTimes(3);
    expect(run.queue.getSnapshot().members.map(({ progress }) => progress.status)).toEqual(['created', 'uncertain', 'uncertain']);
    expect(isTeamEnableRunBlocking(run)).toBe(true);

    const landedThird = { workerId: 'landed-3', sessionId: 'session-3', label: 'reviewer-3', status: 'idle' as const };
    currentWorkers = [...roster.workers, landedThird];
    orcaTeamEnableRuns.view(run, viewId);
    expect(await run.queue.reconcileUncertain()).toEqual([{ memberId: 'third', worker: landedThird }]);
    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(false);
  });

  it('keeps an uncertain first member blocked on complete even when label-matched and clears remote tracking on external team end', async () => {
    hostCreation();
    setDataOwnerGeneration('uncertain-first-and-external-end');
    const isEnded = vi.spyOn(creationState, 'isOrcaCreationTeamEnded').mockResolvedValue(false);
    const leadSessionId = 'remote-lead-first';
    const leadDeviceId = 'remote-device';
    remoteProjectsStore.pinSessionOrigin(leadDeviceId, leadSessionId);
    const roster = teamWithFirst();
    const enableFirst = vi.fn(async (): Promise<OrcaMemberCreationResult> => ({
      status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('Lost first reply') },
    }));
    const run = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId, leadDeviceId, remoteFirstTeam: true,
      members, enableFirst, append: requestCreateOrcaMember,
      readActiveTeamState: async () => noTeam,
      readRoster: async () => roster,
    }, draft, vi.fn(), { viewId })!;
    await run.queue.start();
    expect(run.queue.getSnapshot().reconciliation).toEqual([{ memberId: 'first', worker: roster.workers[0] }]);

    await orcaTeamEnableRuns.complete(run, viewId);
    expect(isTeamEnableRunBlocking(run)).toBe(true);
    expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(leadSessionId, leadDeviceId)).toBe(true);

    orcaTeamEnableRuns.view(run, viewId);
    expect(await orcaTeamEnableRuns.leaveUncertainRemoteTeam(run, viewId)).toBe(true);
    expect(isTeamEnableRunBlocking(run)).toBe(false);

    const secondLead = 'remote-lead-ended';
    remoteProjectsStore.pinSessionOrigin(leadDeviceId, secondLead);
    const landed = { workerId: 'landed-2', sessionId: 'session-2', label: 'reviewer-2', status: 'idle' as const };
    const threeMembers = [...members, { id: 'third', form, displayName: 'Reviewer 3' }];
    const enableSecond = vi.fn(async () => firstCreated(secondLead));
    const appendSecond = vi.fn()
      .mockResolvedValueOnce({
        status: 'uncertain' as const, leadSessionId: secondLead, error: { code: 'OTHER' as const, cause: new Error('Lost reply') },
      })
      .mockResolvedValueOnce({
        status: 'not-created' as const, error: { code: 'OTHER' as const, cause: new Error('Temporary failure') },
      });
    const endedRun = orcaTeamEnableRuns.start({
      translate: key => key,
      leadSessionId: secondLead, leadDeviceId, remoteFirstTeam: true,
      members: threeMembers, enableFirst: enableSecond, append: appendSecond,
      readActiveTeamState: async () => enableSecond.mock.calls.length ? roster : noTeam,
      readRoster: async () => ({ ...roster, workers: [...roster.workers, landed] }),
    }, draft, vi.fn(), { viewId })!;
    await endedRun.queue.start();
    expect(endedRun.queue.getSnapshot().reconciliation).toEqual([{ memberId: 'next', worker: landed }]);
    expect(endedRun.queue.canRetry('third')).toBe(true);
    expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(secondLead, leadDeviceId)).toBe(true);
    isEnded.mockResolvedValueOnce(true);
    await orcaTeamEnableRuns.complete(endedRun, viewId);
    expect(isTeamEnableRunBlocking(endedRun)).toBe(false);
    expect(endedRun.queue.canRetry('third')).toBe(false);
    expect(orcaTeamEnableRuns.tracksRemoteFirstEnable(secondLead, leadDeviceId)).toBe(false);
  });
});
