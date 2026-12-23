import { afterEach, expect, it, vi } from 'vitest';
import { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET, type OrcaWorkerRolesMutation } from '@cindy/device-link';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { changeWorkerRoles, initialWorkerRoles } from '../../../../main/maker-ipc/workerRolesCore';
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import { readWorkerCreationPrefs, readWorkerRolePrefs, workerPermissionOverride } from '@/state/workerCreationPrefs';
import { orcaTeamEnableRuns } from '../orcaTeamEnableRun';
import * as creationState from '../orcaMemberCreationState';
import { createTeamSubmissionRecorder } from '../workerSubmissionMemory';
import * as deviceMemory from '@/state/agentDeviceModelMemory';
import { createWorkerDraft, type CreateWorkerForm } from '../workerFormDraft';
import { deferWorkerModelMemory, workerModelMemoryFor, type WorkerModelMemoryEdit } from '../workerModelMemory';

const first: CreateWorkerForm = {
  role: 'reviewer', initialTask: 'First actual task', workerPermissionMode: 'auto',
  agent: 'codex', model: 'team-codex', providerId: null,
};
const second: CreateWorkerForm = {
  ...first, role: 'tester', initialTask: 'Second actual task', workerPermissionMode: 'bypassPermissions',
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setDataOwnerGeneration(null);
});

it('keeps the model picker capabilities of the original location', () => {
  for (const device of [null, 'remote-model-memory-device']) {
    const original = workerModelMemoryFor(device);
    const deferred = deferWorkerModelMemory(device, () => [], vi.fn());
    expect(Object.keys(deferred).sort()).toEqual(Object.keys(original).sort());
  }
});

it('keeps single creation on the original remote model memory', () => {
  const record = vi.fn();
  const device = 'single-thinking-device';
  const single = workerModelMemoryFor(device);
  expect(single).toBe(deviceMemory.agentDeviceModelMemoryAccessors(device));
  single.setThinking!('pi', 'provider', 'pi-model', false);
  expect(deviceMemory.getAgentDeviceModelThinking(device, 'pi', 'provider', 'pi-model')).toBe(false);
  const deferred = deferWorkerModelMemory(device, () => [], record);
  expect(deferred.getThinking!('pi', 'provider', 'pi-model')).toBe(false);
  expect(deferred.setThinking).toBeTypeOf('function');
  expect(record).not.toHaveBeenCalled();
});

it.each(['failed GET', 'newer agent after first receipt'] as const)('preserves the remote default engine after %s', async (scenario) => {
  setDataOwnerGeneration('remote-engine-review');
  const initial = initialWorkerRoles(null);
  let current = {
    ...initial,
    defaults: { ...initial.defaults!, agent: 'pi' as const },
  } as ReturnType<typeof initialWorkerRoles>;
  const sent: OrcaWorkerRolesMutation[] = [];
  let reads = 0;
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke: async (_host: string, channel: string, args: unknown[]) => {
    if (channel === ORCA_WORKER_ROLES_GET) {
      reads += 1;
      if (scenario === 'failed GET') throw new Error('Read temporarily unavailable');
      return structuredClone(current);
    }
    if (channel !== ORCA_WORKER_ROLES_APPLY) throw new Error(channel);
    const mutation = args[0] as OrcaWorkerRolesMutation;
    current = changeWorkerRoles(current, mutation);
    sent.push(mutation);
    return current;
  } } } });
  const remember = createTeamSubmissionRecorder(getDataOwnerGeneration(), key => key, 'execution-host');
  remember(first);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(current.roles.find(item => item.role === 'reviewer')).toMatchObject({ task: first.initialTask, permission: 'auto' });
  if (scenario === 'newer agent after first receipt') {
    expect(current.defaults?.agent).toBe('pi');
    current = changeWorkerRoles(current, { kind: 'remember', role: 'developer', task: 'Picked Claude elsewhere',
      choice: { agent: 'claude-code' } });
    remember(second);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(current.roles.find(item => item.role === 'tester')).toMatchObject({ task: second.initialTask, permission: 'bypassPermissions' });
  }
  expect(reads).toBe(0);
  for (const mutation of sent) expect(mutation).not.toHaveProperty('choice');
  expect(current.defaults?.permission).toBe(initial.defaults?.permission);
  expect(current.defaults?.agents).toEqual(initial.defaults?.agents);
  expect(current.defaults?.agent).toBe(scenario === 'failed GET' ? 'pi' : 'claude-code');
});

it('leaves a remote Host task and engine intact for an empty team task', async () => {
  setDataOwnerGeneration('remote-empty-review');
  const invoke = vi.fn();
  vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
  const remember = createTeamSubmissionRecorder(getDataOwnerGeneration(), key => key, 'execution-host');
  remember({ ...first, initialTask: '' });
  await Promise.resolve();
  await Promise.resolve();
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  ['companion', { botId: 'companion' }],
  ['source context', { carrySourceContext: false }],
] as const)('saves model edits for a confirmed %s without saving its role', async (kind, identity) => {
  vi.spyOn(creationState, 'readOrcaCreationRoster').mockResolvedValue({ teamId: 'existing-team', workers: [] });
  const owner = `confirmed-${kind}`;
  const leadSessionId = `lead-${kind}`;
  const device = `computer-${kind}`;
  setDataOwnerGeneration(owner);
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
  const storage = new Map<string, string>();
  vi.stubGlobal('window', {
    electronAPI: { workerPrefsOwnerScopeKey: dataOwnerStorageKey },
    dispatchEvent: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  });
  const members = [first, { ...second, ...identity }, { ...first, role: 'developer' }, { ...first, role: 'architect' }]
    .map((form, index) => ({ id: String(index), form, displayName: form.role }));
  const efforts = ['low', 'medium', 'high', 'max'] as const;
  const key = ['codex', 'receipt-provider', first.model] as const;
  const memory = workerModelMemoryFor(device);
  const draft = {
    pinnedDevices: [], customRoles: [],
    members: members.map(({ id }, index) => ({
      id, values: { ...createWorkerDraft(false), pendingModelMemoryEdits: [
        { deviceId: device, kind: 'effort', args: [...key, efforts[index]] } satisfies WorkerModelMemoryEdit,
      ] },
    })),
  };
  const rejecting = Promise.withResolvers<void>();
  const rejection = Promise.withResolvers<void>();
  const observed: ReturnType<typeof memory.getEffort>[] = [];
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId, members, expectedTeamId: 'existing-team',
    readActiveTeamState: async () => ({ teamId: 'existing-team', hardLimit: 5, workers: [] }),
    append: async ({ form, label, shouldProceed }) => {
      if (form.role === 'tester') await vi.waitFor(() => expect(memory.getEffort(...key)).toBe('low'));
      if (form.role === 'architect') {
        await rejection.promise;
        expect(shouldProceed()).toBe(false);
        return { status: 'not-created', leadSessionId, error: { code: 'CANCELLED', cause: new Error('Stopped before write') } };
      }
      observed.push(memory.getEffort(...key));
      if (form.role === 'developer') {
        rejecting.resolve();
        await rejection.promise;
        return { status: 'not-created', leadSessionId, error: { code: 'OTHER', cause: new Error('Worker rejected') } };
      }
      return {
        status: 'created', leadSessionId, workerId: `worker-${label}`,
        workerSessionId: `session-${label}`, label, dispatched: false,
      };
    },
  }, draft, undefined, { appendTeam: { id: 'existing-team', existingMembers: [] } });
  const running = run!.queue.start();
  await rejecting.promise;
  run!.queue.stop();
  rejection.resolve();
  const result = await running;
  expect(result.members.map(member => member.progress.status)).toEqual(['created', 'created', 'not-created', 'not-started']);
  expect(observed).toEqual([undefined, 'low', 'medium']);
  expect(memory.getEffort(...key)).toBe('medium');
  expect(readWorkerRolePrefs(readWorkerCreationPrefs(), owner).memory).toEqual({
    reviewer: expect.objectContaining({ permission: 'auto' }),
  });
});

it('remembers a Worker once when the roster confirms a lost creation receipt', async () => {
  const owner = 'roster-confirmation-review';
  setDataOwnerGeneration(owner);
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_CINDY_ORCA_TEAM_MODE', '1');
  const storage = new Map<string, string>();
  const dispatchEvent = vi.fn();
  vi.stubGlobal('window', {
    electronAPI: { workerPrefsOwnerScopeKey: dataOwnerStorageKey },
    dispatchEvent,
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) },
  });
  const previous = readWorkerCreationPrefs();
  const leadSessionId = 'roster-confirmation-lead';
  const worker = { workerId: 'created-worker', sessionId: 'created-session', label: 'reviewer', status: 'idle' } as const;
  const readRoster = vi.fn()
    .mockResolvedValueOnce({ teamId: 'existing-team', workers: [] })
    .mockResolvedValue({ teamId: 'existing-team', workers: [worker] });
  const members = [{ id: 'reviewer', form: first, displayName: 'Reviewer' }];
  const provider = 'receipt-provider';
  const device = 'receipt-execution-computer';
  const original = workerModelMemoryFor(device);
  const edits: WorkerModelMemoryEdit[] = [];
  const deferred = deferWorkerModelMemory(device, () => edits, edit => edits.push(edit));
  const readFast = () => original.getFast('codex', provider, first.model);
  const thinking = ['pi', provider, 'thinking-model'] as const;
  const reset = ['pi', provider, 'reset-model'] as const;
  original.setThinking!(...thinking, false);
  original.setThinking!(...reset, false);
  original.setEffort(...reset, 'high');
  original.setFast(...reset, true);
  expect(deferred.getThinking!(...thinking)).toBe(false);
  deferred.setThinking!(...thinking, true);
  deferred.setThinking!(...reset, true);
  deferred.clearThinking!(...reset);
  deferred.clearEffort!(...reset);
  deferred.clearFast!(...reset);
  deferred.setFast('codex', provider, first.model, true);
  expect(deferred.getThinking!(...thinking)).toBe(true);
  expect(deferred.getThinking!(...reset)).toBeUndefined();
  expect(deferred.getEffort(...reset)).toBeUndefined();
  expect(deferred.getFast(...reset)).toBeUndefined();
  dispatchEvent.mockClear();
  const draft = { pinnedDevices: [], customRoles: [], members: [{
    id: 'reviewer',
    values: { ...createWorkerDraft(false), initialTask: first.initialTask, pendingModelMemoryEdits: edits },
  }] } satisfies import('../workerTeamDraft').WorkerTeamDraft;
  const run = orcaTeamEnableRuns.start({
    translate: key => key,
    leadSessionId, members,
    expectedTeamId: 'existing-team',
    readActiveTeamState: async () => ({ teamId: 'existing-team', hardLimit: 5, workers: [] }),
    append: async ({ label }) => {
      expect(label).toBe(worker.label);
      return { status: 'uncertain', leadSessionId, error: { code: 'OTHER', cause: new Error('Lost receipt after creation') } };
    },
    readRoster,
  }, draft, undefined, { appendTeam: { id: 'existing-team', existingMembers: [] } });
  const result = await run!.queue.start();
  expect(result.reconciliation).toEqual([]);
  expect(result.members[0].progress.status).toBe('uncertain');
  expect(readWorkerCreationPrefs()).toEqual(previous);
  expect(dispatchEvent).not.toHaveBeenCalled();
  expect(readFast()).toBeUndefined();
  expect(original.getThinking!(...thinking)).toBe(false);
  expect(original.getThinking!(...reset)).toBe(false);
  expect(original.getEffort(...reset)).toBe('high');
  expect(original.getFast(...reset)).toBe(true);
  await expect(run!.queue.reconcileUncertain()).resolves.toEqual([{ memberId: 'reviewer', worker }]);
  const saved = readWorkerCreationPrefs();
  expect(readWorkerRolePrefs(saved, owner).memory.reviewer).toEqual({ task: first.initialTask, permission: 'auto' });
  expect(workerPermissionOverride(saved, owner)).toBe('auto');
  expect(saved.lastAgent).toBe(previous.lastAgent);
  expect(dispatchEvent).toHaveBeenCalledOnce();
  expect(readFast()).toBe(true);
  expect(original.getThinking!(...thinking)).toBe(true);
  expect(original.getThinking!(...reset)).toBeUndefined();
  expect(original.getEffort(...reset)).toBeUndefined();
  expect(original.getFast(...reset)).toBeUndefined();
  original.setFast('codex', provider, first.model, false);
  await expect(run!.queue.reconcileUncertain()).resolves.toEqual([{ memberId: 'reviewer', worker }]);
  expect(dispatchEvent).toHaveBeenCalledOnce();
  expect(readFast()).toBe(false);
});
