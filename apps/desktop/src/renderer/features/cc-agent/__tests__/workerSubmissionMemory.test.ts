import { afterEach, expect, it, vi } from 'vitest';
import { ORCA_WORKER_ROLES_APPLY, ORCA_WORKER_ROLES_GET, type OrcaWorkerRolesMutation } from '@cindy/device-link';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { changeWorkerRoles, initialWorkerRoles } from '../../../../main/maker-ipc/workerRolesCore';
import { dataOwnerStorageKey } from '../../../../main/dataOwnerPath';
import { readWorkerCreationPrefs, readWorkerRolePrefs, workerPermissionOverride } from '@/state/workerCreationPrefs';
import { orcaTeamEnableRuns } from '../orcaTeamEnableRun';
import { createTeamSubmissionRecorder } from '../workerSubmissionMemory';
import * as deviceMemory from '@/state/agentDeviceModelMemory';
import { createWorkerDraft, type CreateWorkerForm } from '../workerFormDraft';
import { deferWorkerModelMemory, workerModelMemoryFor, writeWorkerModelMemoryEdits, type WorkerModelMemoryEdit } from '../workerModelMemory';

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
  const record = vi.fn();
  const local = deferWorkerModelMemory(null, () => [], record);
  for (const method of ['getThinking', 'setThinking', 'clearThinking', 'clearEffort', 'clearFast', 'supportsAgent', 'editMany'] as const) {
    expect(local[method]).toBeUndefined();
    expect(workerModelMemoryFor(null)[method]).toBeUndefined();
  }

  const device = 'single-thinking-device';
  const single = workerModelMemoryFor(device);
  expect(single).toBe(deviceMemory.agentDeviceModelMemoryAccessors(device));
  single.setThinking!('pi', 'provider', 'pi-model', false);
  expect(deviceMemory.getAgentDeviceModelThinking(device, 'pi', 'provider', 'pi-model')).toBe(false);
  const deferred = deferWorkerModelMemory(device, () => [], record);
  expect(deferred.getThinking!('pi', 'provider', 'pi-model')).toBe(false);
  expect(deferred.setThinking).toBeTypeOf('function');
  expect(deferred.supportsAgent).toBeUndefined();
  expect(deferred.editMany).toBeUndefined();
  expect(record).not.toHaveBeenCalled();
});

it('keeps a supported batch intact and reads pending edits in order', () => {
  const device = 'batch-device';
  const original = deviceMemory.agentDeviceModelMemoryAccessors(device);
  const editMany = vi.fn(() => true);
  vi.spyOn(deviceMemory, 'agentDeviceModelMemoryAccessors').mockReturnValue({
    ...original, supportsAgent: agent => agent === 'pi', editMany,
  });
  const edits: WorkerModelMemoryEdit[] = [];
  const memory = deferWorkerModelMemory(device, () => edits, edit => edits.push(edit));
  const key = ['pi', 'provider', 'pi-model'] as const;
  const slot = { agent: key[0], providerId: key[1], model: key[2] };
  memory.setEffort(...key, 'low');
  expect(memory.supportsAgent!('pi')).toBe(true);
  expect(memory.supportsAgent!('codex')).toBe(false);
  expect(memory.editMany!([{ ...slot, providerId: '', kind: 'clear-effort' }])).toBe(false);
  const batch = [{ ...slot, kind: 'clear-effort' }, { ...slot, kind: 'set-fast', enabled: false }] as const;
  expect(memory.editMany!(batch)).toBe(true);
  expect(memory.getEffort(...key)).toBeUndefined();
  expect(memory.getFast(...key)).toBe(false);
  memory.setEffort(...key, 'high');
  expect(memory.getEffort(...key)).toBe('high');
  expect(editMany).not.toHaveBeenCalled();
  writeWorkerModelMemoryEdits(edits);
  expect(editMany).toHaveBeenCalledExactlyOnceWith(batch);
  expect(original.getEffort(...key)).toBe('high');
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
