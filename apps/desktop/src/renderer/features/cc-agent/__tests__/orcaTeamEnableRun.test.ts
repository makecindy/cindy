import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readWorkerCreationPrefs, readWorkerRolePrefs, workerPermissionOverride } from '@/state/workerCreationPrefs';
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import { dispatchDeferredUiAssignment } from '../deferredUiAssignment';
import { readNewTaskTeamDraft } from '../newTaskTeamDraft';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from '../orcaMemberCreation';
import type { OrcaActiveTeamCreationState } from '../orcaMemberCreationQueue';
import { isTeamEnableRunBlocking, orcaTeamEnableRuns } from '../orcaTeamEnableRun';
import * as creationState from '../orcaMemberCreationState';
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
  const createWorker = vi.fn(async () => ({
    workerId: 'next-worker', workerSessionId: 'next-session', dispatched: false,
  }));
  vi.stubGlobal('window', { electronAPI: { localDb: { orcaWorkflows: { createWorker } } } });
  return createWorker;
}

afterEach(() => {
  setDataOwnerGeneration(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Orca team enable progress', () => {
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
});
