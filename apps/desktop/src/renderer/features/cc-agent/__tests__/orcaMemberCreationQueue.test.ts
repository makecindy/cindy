import { afterEach, describe, expect, it, vi } from 'vitest';

import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { requestCreateOrcaMember, type OrcaMemberCreationResult } from '../orcaMemberCreation';
import {
  createOrcaMemberCreationQueue,
  type OrcaActiveTeamCreationState,
  type OrcaMemberCreationQueueInput,
  type OrcaQueuedMember,
} from '../orcaMemberCreationQueue';

type Request = Parameters<OrcaMemberCreationQueueInput['append']>[0];
type Created = Extract<OrcaMemberCreationResult, { status: 'created' }>;

const leadSessionId = 'lead-1';

function members(...devices: (string | undefined)[]): OrcaQueuedMember[] {
  return devices.map((executionDeviceId, index) => ({
    id: `row-${index + 1}`,
    form: {
      role: 'tester',
      agent: 'codex',
      model: 'gpt-5.4',
      providerId: null,
      initialTask: '',
      executionDeviceId,
    },
  }));
}

function created(label: string, actualLead = leadSessionId): Created {
  return {
    status: 'created',
    leadSessionId: actualLead,
    workerId: `worker-${label}`,
    workerSessionId: `session-${label}`,
    label,
    dispatched: false,
  };
}

function worker(result: Created): OrcaActiveTeamCreationState['workers'][number] {
  return { workerId: result.workerId, sessionId: result.workerSessionId, label: result.label, status: 'idle' };
}

function state(overrides: Partial<OrcaActiveTeamCreationState> = {}): OrcaActiveTeamCreationState {
  return { teamId: 'team-1', hardLimit: 12, workers: [], ...overrides };
}

function writes() {
  return vi.fn<OrcaMemberCreationQueueInput['append']>(async ({ leadSessionId, label }) => created(label, leadSessionId));
}

function gatedWrite() {
  return { started: Promise.withResolvers<Request>(), receipt: Promise.withResolvers<OrcaMemberCreationResult>() };
}

afterEach(() => {
  __testing.reset();
  revokedDevicesStore.clearAll();
  vi.unstubAllGlobals();
});

describe('Orca member creation queue', () => {
  it('requests non-ASCII roles once and allocates distinct labels without changing their roles', async () => {
    const suggest = vi.fn().mockResolvedValue({ 前端a: 'frontend', 'ui设计师': 'designer', 审核: null });
    vi.stubGlobal('window', { electronAPI: { orcaSuggestWorkerLabels: suggest } });
    const queuedMembers = members(undefined, undefined, 'office', 'office', 'office', undefined);
    const roles = ['前端A', '前端A', 'UI设计师', '审核', 'reviewer', 'Build QA'];
    for (const [index, member] of queuedMembers.entries()) member.form.role = roles[index];
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1', leadSessionId, members: queuedMembers, append,
      readActiveTeamState: async () => state({ workers: [worker(created('frontend'))] }),
    });

    const result = await queue.start();

    expect(suggest).toHaveBeenCalledExactlyOnceWith(['前端A', 'UI设计师', '审核']);
    expect(result.members.map(({ label }) => label)).toEqual([
      'frontend-2', 'frontend-3', 'designer', 'worker', 'reviewer', 'build-qa',
    ]);
    expect(append.mock.calls.map(([request]) => request.form.role).sort()).toEqual([...roles].sort());
  });

  it('does not continue creation if the account switches while suggestions are pending', async () => {
    setDataOwnerGeneration('owner-a');
    const pending = Promise.withResolvers<Record<string, string>>();
    const suggest = vi.fn().mockReturnValue(pending.promise);
    vi.stubGlobal('window', { electronAPI: { orcaSuggestWorkerLabels: suggest } });
    const [member] = members(undefined);
    member.form.role = '审核';
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1', leadSessionId, members: [member], append,
      readActiveTeamState: async () => state(),
    });

    const running = queue.start();
    await vi.waitFor(() => expect(suggest).toHaveBeenCalledExactlyOnceWith(['审核']));
    setDataOwnerGeneration('owner-b');
    pending.resolve({ 审核: 'reviewer' });
    const result = await running;

    expect(append).not.toHaveBeenCalled();
    expect(result.members[0].progress).toEqual({ status: 'not-started', reason: 'owner-changed' });
  });

  it.each([false, true])('asks the host to recover a stranded team only when its roster is empty (has workers: %s)', async hasWorkers => {
    const enableFirst = writes();
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      leadSessionId, single: true, members: members(undefined), enableFirst, append,
      readActiveTeamState: async () => state({ workers: hasWorkers ? [worker(created('existing'))] : [] }),
    });
    const result = await queue.start();
    expect(append).not.toHaveBeenCalled();
    if (hasWorkers) {
      expect(enableFirst).not.toHaveBeenCalled();
      expect(result.members[0].progress).toEqual({ status: 'not-started', reason: 'team-changed' });
    } else {
      expect(enableFirst).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ leadSessionId, label: 'tester' }));
      expect(result.members[0].progress).toMatchObject({ status: 'created' });
    }
  });

  it('allocates the whole batch before starting and appends to the actual companion Lead after the first receipt', async () => {
    const first = gatedWrite();
    const actualLead = 'new-companion-lead';
    const queueMembers = members(undefined, 'office', undefined);
    const enableFirst = vi.fn((request: Request) => {
      first.started.resolve(request);
      return first.receipt.promise;
    });
    const append = writes();
    const readActiveTeamState = vi.fn(async (id: string) => id === leadSessionId
      ? state({ teamId: null })
      : state({ workers: [worker(created('tester', actualLead))] }));
    const queue = createOrcaMemberCreationQueue({
      leadSessionId, members: queueMembers, readActiveTeamState, enableFirst, append,
    });
    const notification = vi.fn();
    const stopListening = queue.subscribe(notification);

    const running = queue.start();
    const firstRequest = await first.started.promise;
    expect(firstRequest).toMatchObject({ leadSessionId, label: 'tester' });
    expect(queue.getSnapshot().members.map(member => member.label)).toEqual(['tester', 'tester-2', 'tester-3']);
    expect(queue.getSnapshot().members.map(member => member.progress.status)).toEqual(['creating', 'pending', 'pending']);
    expect(append).not.toHaveBeenCalled();
    stopListening();
    const notificationsBeforeDismiss = notification.mock.calls.length;

    first.receipt.resolve(created('tester', actualLead));
    const finished = await running;
    expect(finished.leadSessionId).toBe(actualLead);
    expect(append.mock.calls.map(([request]) => [request.leadSessionId, request.label])).toEqual([
      [actualLead, 'tester-2'], [actualLead, 'tester-3'],
    ]);
    expect(finished.members.map(member => member.progress.status)).toEqual(['created', 'created', 'created']);
    expect(notification).toHaveBeenCalledTimes(notificationsBeforeDismiss);
  });

  it('waits for each pair on the same computer while another computer starts its next pair', async () => {
    const labels = ['tester', 'tester-2', 'tester-3', 'tester-4', 'tester-5', 'tester-6'];
    const gates = new Map(labels.map(label => [label, gatedWrite()]));
    const append = vi.fn((request: Request) => {
      const gate = gates.get(request.label)!;
      gate.started.resolve(request);
      return gate.receipt.promise;
    });
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      members: members('a', 'a', 'a', 'b', 'b', 'b'),
      readActiveTeamState: async () => state(),
      append,
    });

    const running = queue.start();
    const firstRound = [labels[0], labels[1], labels[3], labels[4]];
    await Promise.all(firstRound.map(label => gates.get(label)!.started.promise));
    expect(append.mock.calls.map(([request]) => request.label)).toEqual(firstRound);

    for (const label of [labels[0], labels[3], labels[4]]) gates.get(label)!.receipt.resolve(created(label));
    await gates.get(labels[5])!.started.promise;
    expect(append.mock.calls.map(([request]) => request.label)).toEqual([...firstRound, labels[5]]);
    gates.get(labels[1])!.receipt.resolve(created(labels[1]));
    await gates.get(labels[2])!.started.promise;
    gates.get(labels[2])!.receipt.resolve(created(labels[2]));
    gates.get(labels[5])!.receipt.resolve(created(labels[5]));

    const finished = await running;
    expect(finished.members.map(member => member.progress.status)).toEqual(Array(6).fill('created'));
  });

  it('keeps the remaining members unsent after the first rejection and starts them only after an explicit retry succeeds', async () => {
    const cause = new Error('[SESSION_RUNNING] host busy');
    const firstFailure: OrcaMemberCreationResult = {
      status: 'not-created', leadSessionId, error: { code: 'BUSY', cause },
    };
    const enableFirst = writes().mockResolvedValueOnce(firstFailure);
    const append = writes();
    const readActiveTeamState = vi.fn()
      .mockResolvedValueOnce(state({ teamId: null }))
      .mockResolvedValueOnce(state({ teamId: null }))
      .mockResolvedValueOnce(state({ workers: [worker(created('tester'))] }));
    const queue = createOrcaMemberCreationQueue({
      leadSessionId, members: members(undefined, 'office'), readActiveTeamState, enableFirst, append,
    });

    const failed = await queue.start();
    expect(failed.members.map(member => member.progress)).toEqual([
      firstFailure, { status: 'not-started', reason: 'first-member-failed' },
    ]);
    expect(append).not.toHaveBeenCalled();
    await queue.retry(['row-1']);
    expect(enableFirst).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: 'tester-2' }));
  });

  it('retries a blocked first member after access is restored and waits for its receipt before appending', async () => {
    const planned = members(undefined, 'office');
    planned[0].form.agentDeviceId = 'model-computer';
    revokedDevicesStore.markRevoked('model-computer');
    const first = gatedWrite();
    const enableFirst = vi.fn((request: Request) => {
      first.started.resolve(request);
      return first.receipt.promise;
    });
    const append = writes();
    let current = state({ teamId: null });
    const queue = createOrcaMemberCreationQueue({
      leadSessionId, members: planned, readActiveTeamState: async () => current, enableFirst, append,
    });

    const blocked = await queue.start();
    expect(blocked.members.map(member => member.progress)).toEqual([
      { status: 'not-started', reason: 'device-unavailable' },
      { status: 'not-started', reason: 'first-member-failed' },
    ]);
    await expect(queue.retry(['row-1'])).resolves.toEqual(blocked);
    expect(enableFirst).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();

    revokedDevicesStore.clearRevoked('model-computer');
    const retrying = queue.retry(['row-1']);
    await expect(Promise.race([first.started.promise, retrying])).resolves.toMatchObject({ label: 'tester' });
    expect(append).not.toHaveBeenCalled();

    const receipt = created('tester');
    current = state({ workers: [worker(receipt)] });
    first.receipt.resolve(receipt);
    const finished = await retrying;
    expect(enableFirst).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ label: 'tester-2' }));
    expect(finished.members.map(member => member.progress.status)).toEqual(['created', 'created']);
  });

  it('does not retry a cancelled first member when its companion Lead has already been created', async () => {
    const planned = members(undefined, 'office');
    planned[0].form.agentDeviceId = 'model-computer';
    const createLead = vi.fn(() => 'new-companion-lead');
    const enableFirst = vi.fn<NonNullable<OrcaMemberCreationQueueInput['enableFirst']>>(async request => {
      expect(request.shouldProceed()).toBe(true);
      const newLead = createLead();
      revokedDevicesStore.markRevoked('model-computer');
      expect(request.shouldProceed()).toBe(false);
      return {
        status: 'not-created', leadSessionId: newLead,
        error: { code: 'CANCELLED', cause: new Error('stopped before enable') },
      };
    });
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      leadSessionId, members: planned, readActiveTeamState: async () => state({ teamId: null }), enableFirst, append,
    });

    const finished = await queue.start();
    expect(finished.members[0].progress).toEqual({ status: 'not-started', reason: 'device-unavailable' });
    revokedDevicesStore.clearRevoked('model-computer');
    await expect(queue.retry(['row-1'])).resolves.toEqual(finished);
    expect(createLead).toHaveBeenCalledTimes(1);
    expect(enableFirst).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
  });

  it('keeps a first-member timeout and the rest of the batch unsent even if the refreshed roster has that label', async () => {
    const actualLead = 'new-companion-lead';
    const firstTimeout: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId: actualLead, error: { code: 'OTHER', cause: new Error('lost enable reply') },
    };
    const observed = worker(created('tester', actualLead));
    const enableFirst = writes().mockResolvedValueOnce(firstTimeout);
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      leadSessionId,
      members: members(undefined, 'office'),
      readActiveTeamState: async () => state({ teamId: null }),
      readRoster: async id => id === actualLead ? state({ workers: [observed] }) : null,
      enableFirst,
      append,
    });

    const result = await queue.start();
    await expect(queue.reconcileUncertain()).resolves.toEqual([{ memberId: 'row-1', worker: observed }]);
    await expect(queue.retry(['row-1'])).resolves.toEqual(result);
    expect(result.members.map(member => member.progress)).toEqual([
      firstTimeout, { status: 'not-started', reason: 'first-member-uncertain' },
    ]);
    expect(enableFirst).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
  });

  it('reconciles against the actual companion Lead when stopped during the first write', async () => {
    const first = gatedWrite();
    const actualLead = 'new-companion-lead';
    const observed = worker(created('tester', actualLead));
    const readRoster = vi.fn(async (id: string) => id === actualLead ? state({ workers: [observed] }) : null);
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      leadSessionId,
      members: members(undefined, 'office'),
      readActiveTeamState: async () => state({ teamId: null }),
      readRoster,
      enableFirst: request => {
        first.started.resolve(request);
        return first.receipt.promise;
      },
      append,
    });
    const running = queue.start();
    await first.started.promise;
    queue.stop();
    const timeout: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId: actualLead, error: { code: 'OTHER', cause: new Error('lost enable reply') },
    };
    first.receipt.resolve(timeout);

    const result = await running;
    expect(result.leadSessionId).toBe(actualLead);
    expect(result.members.map(member => member.progress)).toEqual([
      timeout, { status: 'not-started', reason: 'stopped' },
    ]);
    expect(result.reconciliation).toEqual([{ memberId: 'row-1', worker: observed }]);
    expect(readRoster.mock.calls).toEqual([[actualLead]]);
    expect(append).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'state-unavailable'],
    [state({ hardLimit: 1, workers: [worker(created('already-active'))] }), 'capacity'],
  ] as const)('does not send before the Lead confirms usable capacity', async (leadState, reason) => {
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId, members: members(undefined, 'office'), readActiveTeamState: async () => leadState, append,
    });
    const finished = await queue.start();
    expect(append).not.toHaveBeenCalled();
    expect(finished.members.map(member => member.progress)).toEqual([
      { status: 'not-started', reason }, { status: 'not-started', reason },
    ]);
  });

  it('stops unsent rows when another window takes the remaining slot', async () => {
    const failure: OrcaMemberCreationResult = {
      status: 'not-created',
      leadSessionId,
      error: { code: 'WORKER_LIMIT_HARD_EXCEEDED', cause: new Error('another window got the slot') },
    };
    const append = writes().mockResolvedValueOnce(failure);
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      members: members('a', 'b', 'c'),
      readActiveTeamState: async () => state({ hardLimit: 2, workers: [worker(created('existing'))] }),
      append,
    });
    const finished = await queue.start();
    expect(append).toHaveBeenCalledTimes(1);
    expect(finished.members.map(member => member.progress)).toEqual([
      failure, { status: 'not-started', reason: 'capacity' }, { status: 'not-started', reason: 'capacity' },
    ]);
  });

  it('releases a reservation when a previously listed member is removed from the authoritative roster', async () => {
    const first = created('tester');
    const second = created('tester-2');
    const append = writes();
    const readActiveTeamState = vi.fn()
      .mockResolvedValueOnce(state({ teamId: null, hardLimit: 2 }))
      .mockResolvedValueOnce(state({ hardLimit: 2, workers: [worker(first)] }))
      .mockResolvedValueOnce(state({ hardLimit: 2, workers: [worker(second)] }));
    const queue = createOrcaMemberCreationQueue({
      leadSessionId,
      members: members(undefined, undefined, 'office'),
      enableFirst: writes(),
      readActiveTeamState,
      append,
    });

    const finished = await queue.start();
    expect(append.mock.calls.map(([request]) => request.label)).toEqual(['tester-2', 'tester-3']);
    expect(finished.members.map(member => member.progress.status)).toEqual(['created', 'created', 'created']);
  });

  it('surfaces a roster match for an uncertain row and retries only an explicitly rejected row', async () => {
    const uncertain: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('lost reply') },
    };
    const rejected: OrcaMemberCreationResult = {
      status: 'not-created', leadSessionId, error: { code: 'DUPLICATE_LABEL', cause: new Error('name already used') },
    };
    const append = writes().mockResolvedValueOnce(uncertain).mockResolvedValueOnce(rejected);
    let current = state();
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      members: members('a', 'a'),
      readActiveTeamState: async () => current,
      readRoster: async () => current,
      append,
    });
    await queue.start();
    const observed = worker(created('tester'));
    current = state({ workers: [observed, worker(created('tester-2'))] });
    await expect(queue.reconcileUncertain()).resolves.toEqual([{ memberId: 'row-1', worker: observed }]);
    expect(queue.getSnapshot().members[0].progress).toEqual(uncertain);
    expect(append).toHaveBeenCalledTimes(2);

    const retried = await queue.retry(['row-1', 'row-2']);
    expect(append.mock.calls.map(([request]) => request.label)).toEqual(['tester', 'tester-2', 'tester-3']);
    expect(retried.members.map(member => member.progress.status)).toEqual(['uncertain', 'created']);
  });

  it('does not requeue a rejected member when the queue stops before a retry starts', async () => {
    const rejected: OrcaMemberCreationResult = {
      status: 'not-created', leadSessionId, error: { code: 'BUSY', cause: new Error('host is busy') },
    };
    const append = writes().mockResolvedValueOnce(rejected);
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId, members: members(undefined), readActiveTeamState: async () => state(), append,
    });
    await queue.start();

    const retrying = queue.retry(['row-1']);
    queue.stop('team-changed');

    const finished = await retrying;
    expect(finished.members[0].progress).toEqual(rejected);
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('stops unsent rows on a revoked computer and lets another computer finish', async () => {
    const failure: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId,
      error: { code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_ACCESS_REVOKED', cause: new Error('access revoked') },
    };
    const first = gatedWrite();
    const append = writes().mockImplementationOnce(request => {
      first.started.resolve(request);
      return first.receipt.promise;
    });
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      members: members('a', 'a', 'a', 'b', 'b', 'b'),
      readActiveTeamState: async () => state(),
      readRoster: async () => state(),
      append,
    });
    const running = queue.start();
    await first.started.promise;
    revokedDevicesStore.markRevoked('a');
    first.receipt.resolve(failure);
    const finished = await running;
    expect(finished.members[2].progress).toEqual({ status: 'not-started', reason: 'device-unavailable' });
    expect(append.mock.calls.map(([request]) => request.form.executionDeviceId)).toEqual(['a', 'a', 'b', 'b', 'b']);
  });

  it('continues with ordinary members on a computer that rejects one unsupported model group', async () => {
    const failure: OrcaMemberCreationResult = {
      status: 'not-created', leadSessionId,
      error: { code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED', cause: new Error('model groups unsupported') },
    };
    const append = writes().mockResolvedValueOnce(failure);
    const queueMembers = members('a', 'a', 'a');
    queueMembers[0].form = { ...queueMembers[0].form, modelGroup: 'group-1' };
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1', leadSessionId, members: queueMembers, readActiveTeamState: async () => state(), append,
    });
    const finished = await queue.start();
    expect(finished.members.map(member => member.progress.status)).toEqual(['not-created', 'created', 'created']);
    expect(append).toHaveBeenCalledTimes(3);
  });

  it('stops all unsent members across computers if access to their remote Lead is revoked', async () => {
    const failure: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId,
      error: {
        code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_ACCESS_REVOKED',
        cause: new Error('[DEVICE_LINK_ACCESS_REVOKED] access revoked by target device'),
      },
    };
    const append = writes().mockResolvedValueOnce(failure);
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      leadDeviceId: 'lead-computer',
      members: members('a', 'b', 'c'),
      readActiveTeamState: async () => state({ hardLimit: 1 }),
      append,
    });
    const finished = await queue.start();
    expect(append).toHaveBeenCalledTimes(1);
    expect(finished.members.map(member => member.progress)).toEqual([
      failure, { status: 'not-started', reason: 'device-unavailable' }, { status: 'not-started', reason: 'device-unavailable' },
    ]);
  });

  it.each([
    { leadDeviceId: 'remote-lead', model: { agentDeviceId: 'model-computer' } },
    { leadDeviceId: undefined, model: { modelGroup: 'group-1' } },
  ])('continues ordinary members on the same execution computer when only the model computer revokes access (%o)', async ({
    leadDeviceId, model,
  }) => {
    const planned = members('execution-computer', 'execution-computer', 'execution-computer');
    planned[0].form = { ...planned[0].form, ...model };
    const failure: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId,
      error: {
        code: 'DEVICE_UNAVAILABLE', ipcCode: 'DEVICE_LINK_ACCESS_REVOKED',
        cause: new Error('[DEVICE_LINK_ACCESS_REVOKED] The model computer has revoked access from the task computer.'),
      },
    };
    const append = writes().mockResolvedValueOnce(failure);
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      leadDeviceId,
      members: planned,
      readActiveTeamState: async () => state(),
      readRoster: async () => state(),
      append,
    });

    const finished = await queue.start();
    expect(finished.members.map(member => member.progress.status)).toEqual(['uncertain', 'created', 'created']);
    expect(append.mock.calls.map(([request]) => request.label)).toEqual(['tester', 'tester-2', 'tester-3']);
  });

  it('retries only the append that was blocked at the write boundary after model access is restored', async () => {
    const planned = members('execution-computer', 'execution-computer');
    planned[1].form.agentDeviceId = 'model-computer';
    const pending = Promise.withResolvers<Request>();
    const preflight = Promise.withResolvers<void>();
    const write = writes();
    const append: OrcaMemberCreationQueueInput['append'] = async request => {
      if (request.label === 'tester-2') {
        pending.resolve(request);
        await preflight.promise;
      }
      return request.shouldProceed()
        ? write(request)
        : { status: 'not-created', leadSessionId, error: { code: 'CANCELLED', cause: new Error('stopped before write') } };
    };
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      leadDeviceId: 'remote-lead',
      members: planned,
      readActiveTeamState: async () => state(),
      append,
    });

    const running = queue.start();
    await pending.promise;
    revokedDevicesStore.markRevoked('model-computer');
    preflight.resolve();
    const finished = await running;
    expect(finished.members[0].progress).toEqual(created('tester'));
    expect(finished.members[1].progress).toEqual({ status: 'not-started', reason: 'device-unavailable' });
    await expect(queue.retry(['row-2'])).resolves.toEqual(finished);
    expect(write.mock.calls.map(([request]) => request.label)).toEqual(['tester']);

    revokedDevicesStore.clearRevoked('model-computer');
    const retried = await queue.retry(['row-2']);
    expect(retried.members.map(member => member.progress)).toEqual([created('tester'), created('tester-2')]);
    expect(write.mock.calls.map(([request]) => request.label)).toEqual(['tester', 'tester-2']);
  });

  it('checks the team captured by an append queue on the first roster read', async () => {
    const append = writes();
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-original',
      leadSessionId,
      members: members(undefined),
      readActiveTeamState: async () => state({ teamId: 'team-replacement' }),
      append,
    });
    const finished = await queue.start();
    expect(append).not.toHaveBeenCalled();
    expect(finished.members[0].progress).toEqual({ status: 'not-started', reason: 'team-changed' });
  });

  it.each(['replacement-team', null])('stops when the active team changes to %s', async (teamId) => {
    const append = writes();
    const readActiveTeamState = vi.fn()
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(state({ teamId }));
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId, members: members(undefined, undefined, undefined), readActiveTeamState, append,
    });
    const finished = await queue.start();
    expect(append).toHaveBeenCalledTimes(2);
    expect(finished.members[2].progress).toEqual({ status: 'not-started', reason: 'team-changed' });
  });

  it('continues the same team after a member-level NOT_FOUND', async () => {
    const cause = new Error('[NOT_FOUND] companion missing-buddy not found');
    const createWorker = vi.fn(async ({ label }: { label: string }) => created(label)).mockRejectedValueOnce(cause);
    vi.stubGlobal('window', { electronAPI: { localDb: { orcaWorkflows: { createWorker } } } });
    const planned = members(undefined, undefined, undefined);
    planned[0].form.botId = 'missing-buddy';
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1', leadSessionId, members: planned,
      readActiveTeamState: async () => state(),
      append: requestCreateOrcaMember,
    });

    const finished = await queue.start();
    expect(createWorker.mock.calls.map(([request]) => request.label)).toEqual(['tester', 'tester-2', 'tester-3']);
    expect(finished.members.map(member => member.progress)).toEqual([
      { status: 'not-created', leadSessionId, error: { code: 'NOT_FOUND', cause } },
      created('tester-2'),
      created('tester-3'),
    ]);
  });

  it('does not append to a replacement team that only matches the first member by name', async () => {
    const enableFirst = writes();
    const append = writes();
    const readActiveTeamState = vi.fn()
      .mockResolvedValueOnce(state({ teamId: null }))
      .mockResolvedValueOnce(state({ workers: [{ ...worker(created('tester')), workerId: 'another-worker' }] }));
    const queue = createOrcaMemberCreationQueue({
      leadSessionId, members: members(undefined, undefined), readActiveTeamState, enableFirst, append,
    });
    const finished = await queue.start();
    expect(finished.members[0].progress).toEqual(created('tester'));
    expect(finished.members[1].progress).toEqual({ status: 'not-started', reason: 'team-changed' });
    expect(append).not.toHaveBeenCalled();
  });

  it('stops on account change and does not expose a late receipt from the previous account', async () => {
    setDataOwnerGeneration('owner-a');
    const first = gatedWrite();
    const append = writes().mockImplementationOnce(request => {
      first.started.resolve(request);
      return first.receipt.promise;
    });
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      members: members('a', 'b'),
      readActiveTeamState: async () => state({ hardLimit: 1 }),
      append,
    });

    const running = queue.start();
    const request = await first.started.promise;
    setDataOwnerGeneration('owner-b');
    first.receipt.resolve(created(request.label));
    const finished = await running;
    expect(finished.members[0].progress).toMatchObject({ status: 'uncertain', leadSessionId: null });
    expect(finished.members[0].progress).not.toHaveProperty('workerId');
    expect(finished.members[1].progress).toEqual({ status: 'not-started', reason: 'owner-changed' });
    expect(append).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'timeout'] as const)('sends no create after an account switch when append preflight returns %s', async (outcome) => {
    setDataOwnerGeneration('owner-a');
    const started = Promise.withResolvers<void>();
    const capabilities = Promise.withResolvers<{ supportsOrcaWorkerProject: boolean }>();
    const invoke = vi.fn(() => {
      started.resolve();
      return capabilities.promise;
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const planned = members(undefined, 'office');
    planned[0].form = { ...planned[0].form, workingDir: '/project' };
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1',
      leadSessionId,
      leadDeviceId: 'remote-lead',
      members: planned,
      readActiveTeamState: async () => state({ hardLimit: 1 }),
      append: request => requestCreateOrcaMember({ ...request, deviceId: 'remote-lead' }),
    });
    const running = queue.start();
    await started.promise;
    setDataOwnerGeneration('owner-b');
    if (outcome === 'success') capabilities.resolve({ supportsOrcaWorkerProject: true });
    else capabilities.reject(new Error('[DEVICE_LINK_TIMEOUT] capability check timed out'));

    const finished = await running;
    expect(invoke).toHaveBeenCalledExactlyOnceWith('remote-lead', 'maker:get-capabilities', ['claude-code']);
    expect(finished.members.map(member => member.progress)).toEqual([
      { status: 'not-started', reason: 'owner-changed' }, { status: 'not-started', reason: 'owner-changed' },
    ]);
  });

  it.each(['team-1', 'team-replacement', null, undefined])('checks the current team %s after remote append capabilities return', async (teamId) => {
    const started = Promise.withResolvers<void>();
    const capabilities = Promise.withResolvers<{ supportsOrcaWorkerProject: boolean }>();
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'maker:get-capabilities') {
        started.resolve();
        return capabilities.promise;
      }
      return Promise.resolve(created('tester'));
    });
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const planned = members(undefined);
    planned[0].form.workingDir = '/project';
    let current: OrcaActiveTeamCreationState | null = state();
    const readRoster = vi.fn(async () => current);
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1', leadSessionId, leadDeviceId: 'remote-lead', members: planned, readRoster,
      readActiveTeamState: async () => state(),
      append: request => requestCreateOrcaMember({ ...request, deviceId: 'remote-lead' }),
    });

    const running = queue.start();
    await started.promise;
    expect(readRoster).not.toHaveBeenCalled();
    current = teamId === undefined ? null : state({ teamId });
    capabilities.resolve({ supportsOrcaWorkerProject: true });

    const finished = await running;
    const sent = teamId === 'team-1';
    expect(invoke.mock.calls.map(([, channel]) => channel)).toEqual(sent
      ? ['maker:get-capabilities', 'maker:worker:create']
      : ['maker:get-capabilities']);
    expect(readRoster).toHaveBeenCalledExactlyOnceWith(leadSessionId);
    expect(finished.members[0].progress).toEqual(sent ? created('tester') : {
      status: 'not-started', reason: current ? 'team-changed' : 'state-unavailable',
    });
  });

  it('shares a single automatic roster refresh across the uncertain members and an overlapping manual check', async () => {
    const uncertain: OrcaMemberCreationResult = {
      status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('lost reply') },
    };
    const append = writes().mockResolvedValue(uncertain);
    const refreshStarted = Promise.withResolvers<void>();
    const refreshReceipt = Promise.withResolvers<OrcaActiveTeamCreationState>();
    const readActiveTeamState = vi.fn(async () => state());
    const readRoster = vi.fn()
      .mockImplementationOnce(() => {
        refreshStarted.resolve();
        return refreshReceipt.promise;
      })
      .mockResolvedValueOnce(state());
    const queue = createOrcaMemberCreationQueue({
      expectedTeamId: 'team-1', leadSessionId, members: members(undefined, undefined), readActiveTeamState, readRoster, append,
    });
    const running = queue.start();
    await refreshStarted.promise;
    const manual = queue.reconcileUncertain();
    const observed = [worker(created('tester')), worker(created('tester-2'))];
    refreshReceipt.resolve(state({ workers: observed }));

    const finished = await running;
    expect(readActiveTeamState).toHaveBeenCalledTimes(1);
    expect(readRoster).toHaveBeenCalledTimes(1);
    expect(finished.reconciliation).toEqual([
      { memberId: 'row-1', worker: observed[0] }, { memberId: 'row-2', worker: observed[1] },
    ]);
    await expect(manual).resolves.toEqual(finished.reconciliation);
    expect(finished.members.map(member => member.progress)).toEqual([uncertain, uncertain]);
    await expect(queue.reconcileUncertain()).resolves.toEqual([]);
    expect(readActiveTeamState).toHaveBeenCalledTimes(1);
    expect(readRoster).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledTimes(2);
  });
});
