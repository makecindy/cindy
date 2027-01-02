// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';
import { modelGroupCandidateKey } from '../../../../shared/modelGroups';
import type { Session } from '@/lib/ccAgent.types';
import {
  changeWorkerRouteTaskEffort, confirmWorkerRuntimeWrite, pendingWorkerRoute, pickWorkerMergedRoute, readWorkerRuntime,
  resolveWorkerRuntimeTarget, saveWorkerRuntime, selectWorkerModelGroup, workerRuntimeFeatures, workerRuntimeSelection,
  WorkerRuntimeContextConfirmationRequired, WorkerRuntimePartial, WorkerRuntimeUnavailable, type WorkerRuntimeTarget, type WorkerRuntimeRead,
} from '../existingWorkerRuntime';
import { useExistingWorkerRuntime, type WorkerRuntimeAccess } from '../useExistingWorkerRuntime';
import type { WorkerInfo } from '../hooks/workerProjectionStore';

const api = vi.hoisted(() => ({
  local: { switchSessionAgent: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), setFastMode: vi.fn(),
    setPermissionMode: vi.fn(), getSessionAgentSwitchIntent: vi.fn() },
  invoke: vi.fn(), localSession: vi.fn(), remoteSession: vi.fn(), origin: vi.fn(),
  resolve: vi.fn(), bindSession: vi.fn(), commit: vi.fn(), getSessionBinding: vi.fn(), unbindSession: vi.fn(),
}));
vi.mock('@/lib/sessionService', () => ({ get: api.localSession }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: api.origin }));

const team = { id: 'team', leadSessionId: 'lead-task', leadDeviceId: 'lead-computer', localDeviceId: 'here' };
const worker: WorkerInfo = {
  teamId: team.id, leadSessionId: team.leadSessionId, workerId: 'member', sessionId: 'worker-task',
  role: 'reviewer', label: 'review', status: 'running', focused: false, idleSince: null, agent: 'codex', effort: 'high',
};
const localTarget = { sessionId: 'worker-task', deviceId: null, crossDevice: false };
const remoteTarget = { sessionId: 'worker-task', deviceId: 'lead-computer', crossDevice: false };
const settings = {
  id: 'worker-task', status: 'active', orcaRole: 'worker', workingDir: '/demo/layout', orcaLeadSessionId: 'lead-task', agentKind: 'codex',
  model: 'nova', providerId: 'provider', effort: 'high', fastMode: false, permissionMode: 'ask',
} as Session;
const current = () => {};
const check = async () => {};
const connection = (deviceId: string, reachable: boolean | null = true) => ({
  deviceId, remoteSessionId: 'actual-task', deviceName: 'Demo computer', reachable, workingDir: null,
});
const modern = {
  supportsSessionAgentSwitch: true, supportsSessionAgentSwitchCas: true,
  availableModels: [], effortLevels: [], permissionModes: [], hasFastMode: true,
} satisfies AgentCapabilities;
const baseline = (): WorkerRuntimeRead => ({
  session: settings, effective: workerRuntimeSelection(settings), pending: null, binding: null, groupSupport: 'available',
  intentKnown: true, intentFailed: false,
});

beforeEach(() => {
  vi.resetAllMocks();
  setDataOwnerGeneration('worker-runtime-test');
  api.localSession.mockResolvedValue(settings);
  api.remoteSession.mockResolvedValue(settings);
  api.local.getSessionAgentSwitchIntent.mockResolvedValue(null);
  api.getSessionBinding.mockResolvedValue(null);
  api.invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === 'local-db:sessions:get') return api.remoteSession(...args);
    if (channel === 'maker:get-session-agent-switch-intent' || channel === 'model-groups:get-session-binding') return null;
    return undefined;
  });
  vi.stubGlobal('electronAPI', { maker: api.local, deviceLink: { invoke: api.invoke }, modelGroups: api });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setDataOwnerGeneration(null);
});

describe('worker task ownership', () => {
  it('routes local, remote same-host, cross-device, cross-device back to this computer, and buddy tasks', () => {
    expect(resolveWorkerRuntimeTarget(worker, { ...team, leadDeviceId: null })).toEqual(localTarget);
    expect(resolveWorkerRuntimeTarget(worker, team)).toEqual(remoteTarget);
    expect(resolveWorkerRuntimeTarget({ ...worker, executionDevice: connection('worker-computer') }, team)).toEqual({
      sessionId: 'actual-task', deviceId: 'worker-computer', crossDevice: true,
    });
    expect(resolveWorkerRuntimeTarget({ ...worker, executionDevice: connection('here', false) }, team)).toEqual({
      sessionId: 'actual-task', deviceId: null, crossDevice: true,
    });
    expect(resolveWorkerRuntimeTarget({ ...worker, bot: { id: 'bot-id', name: 'Demo', avatar: '', avatarColor: '' } }, team))
      .toEqual(remoteTarget);
  });

  it('rejects an unresolved route, an unreachable computer, a Lead placeholder, and a worker from another team', () => {
    expect(() => resolveWorkerRuntimeTarget({ ...worker, executionDeviceUnresolved: true }, team)).toThrow('unknownDevice');
    expect(() => resolveWorkerRuntimeTarget({ ...worker, executionDevice: connection('offline', false) }, team)).toThrow('offline');
    expect(() => resolveWorkerRuntimeTarget({ ...worker, sessionId: team.leadSessionId }, team)).toThrow('scope');
    expect(() => resolveWorkerRuntimeTarget({ ...worker, teamId: 'previous-team' }, team)).toThrow('scope');
  });

  it('reads the Worker on its explicit host, rejecting sticky conflicts, SSH and released cross-device tasks', async () => {
    await readWorkerRuntime(remoteTarget, team, current);
    expect(api.invoke).toHaveBeenCalledWith('lead-computer', 'local-db:sessions:get', ['worker-task']);
    expect(api.localSession).not.toHaveBeenCalled();
    api.origin.mockReturnValue('another-computer');
    await expect(readWorkerRuntime(remoteTarget, team, current)).rejects.toThrow('scope');
    api.origin.mockReturnValue(undefined);
    api.remoteSession.mockResolvedValue({ ...settings, remoteHostId: 'ssh' });
    await expect(readWorkerRuntime(remoteTarget, team, current)).rejects.toThrow('scope');
    api.remoteSession.mockResolvedValue({ ...settings, workingDir: null });
    await expect(readWorkerRuntime(remoteTarget, team, current)).rejects.toThrow('scope');
    api.remoteSession.mockResolvedValue({ ...settings, source: 'shared' });
    await expect(readWorkerRuntime(remoteTarget, team, current)).rejects.toThrow('scope');
    const target = resolveWorkerRuntimeTarget({ ...worker, executionDevice: connection('peer') }, team);
    api.remoteSession.mockResolvedValue({
      ...settings, id: target.sessionId, orcaRemoteLead: { leadDeviceId: team.leadDeviceId, leadSessionId: team.leadSessionId, releasedAt: 1 },
    });
    await expect(readWorkerRuntime(target, team, current)).rejects.toThrow('scope');
  });

  it.each([localTarget, remoteTarget])('reads a same-host Worker without the projected Lead id on $deviceId', async target => {
    const hostTeam = { ...team, leadDeviceId: target.deviceId };
    const detail = { ...settings, orcaLeadSessionId: undefined };
    (target.deviceId ? api.remoteSession : api.localSession).mockResolvedValue(detail);
    await expect(readWorkerRuntime(target, hostTeam, current)).resolves.toMatchObject({ session: detail });
  });

  it.each([
    { orcaLeadSessionId: 'other-lead' },
    { orcaRole: 'lead' },
    { workingDir: null },
    { orcaRemoteLead: { leadDeviceId: 'lead-computer', leadSessionId: 'lead-task' } },
  ])('rejects invalid same-host Worker ownership even without a Lead projection: %j', async patch => {
    api.localSession.mockResolvedValue({ ...settings, orcaLeadSessionId: undefined, ...patch });
    await expect(readWorkerRuntime(localTarget, { ...team, leadDeviceId: null }, current)).rejects.toThrow('scope');
  });

  it('requires the two remote switch capabilities and the appropriate relocation capability', () => {
    expect(workerRuntimeFeatures(remoteTarget, { ...modern, supportsSessionAgentSwitchCas: false }))
      .toEqual({ cas: false, engine: false, relocate: false });
    expect(workerRuntimeFeatures(remoteTarget, modern)).toEqual({ cas: true, engine: true, relocate: false });
    const caps = { ...modern, supportsOrcaRemoteWorkerAgentRelocation: true };
    expect(workerRuntimeFeatures(remoteTarget, caps).relocate).toBe(false);
    expect(workerRuntimeFeatures({ ...remoteTarget, crossDevice: true }, caps).relocate).toBe(true);
  });
});

describe('runtime writes', () => {
  it('keeps the provider device in switch options and the Worker device as the transport target', async () => {
    const target = { sessionId: 'actual-task', deviceId: 'execution-computer', crossDevice: true };
    const read = baseline();
    api.invoke.mockResolvedValue({ switched: false, deferred: true, engineReady: true });
    const features = workerRuntimeFeatures(target, { ...modern, supportsOrcaRemoteWorkerAgentRelocation: true });
    await expect(saveWorkerRuntime(target, read, {
      ...read.effective, model: 'sol', agentKind: 'claude-code', agentDeviceId: 'provider-computer',
    }, features, check)).resolves.toMatchObject({ decision: 'deferred' });
    expect(api.invoke.mock.calls).toEqual([[
      'execution-computer', 'maker:switch-session-agent',
      ['actual-task', 'claude-code', 'sol', 'provider', 'high', false, { agentDeviceId: 'provider-computer' }],
    ]]);
    expect(api.local.switchSessionAgent).not.toHaveBeenCalled();
  });

  it.each(['codex', 'acp'] as const)('passes the unchanged remote provider when switching from %s to ACP', async agentKind => {
    const read = baseline();
    read.effective = { ...read.effective, agentKind, agentDeviceId: 'B', providerId: agentKind === 'acp' ? 'acp:X' : 'provider' };
    api.invoke.mockResolvedValue({ switched: true, engineReady: true });
    await expect(saveWorkerRuntime(remoteTarget, read, {
      ...read.effective, agentKind: 'acp', providerId: 'acp:Y', model: 'plugin-model',
    }, workerRuntimeFeatures(remoteTarget, modern), check)).resolves.toMatchObject({ decision: 'effective' });
    expect(api.invoke).toHaveBeenCalledExactlyOnceWith('lead-computer', 'maker:switch-session-agent',
      ['worker-task', 'acp', 'plugin-model', 'acp:Y', 'high', false, { agentDeviceId: 'B' }]);
  });

  it.each(['SESSION_RUNNING', 'CONFLICT', 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'])('preserves %s from the task host', async code => {
    const read = baseline();
    api.invoke.mockRejectedValue(new Error(`[${code}] rejected on the host`));
    await expect(saveWorkerRuntime(remoteTarget, read, { ...read.effective, agentKind: 'pi' },
      workerRuntimeFeatures(remoteTarget, modern), check)).rejects.toThrow(code);
  });

  it('uses the ACP provider in set-model and keeps the chosen speed when editing the existing plugin', async () => {
    const read = baseline();
    read.effective = { ...read.effective, agentKind: 'acp', providerId: 'acp:example' };
    await expect(saveWorkerRuntime(localTarget, read, { ...read.effective, model: 'plugin-model', fastMode: true },
      workerRuntimeFeatures(localTarget, modern), check)).resolves.toMatchObject({ decision: 'effective' });
    expect(api.local.setModel).toHaveBeenCalledWith('worker-task', 'plugin-model', 'acp:example', undefined, { effort: 'high', fastMode: true });
  });

  it('does not claim success or commit a decision when the model changes but binding fails', async () => {
    const read = baseline();
    api.resolve.mockResolvedValue({
      outcome: 'routed', decisionId: 'decision',
      route: { agentKind: 'codex', providerId: 'provider', model: 'new-model', effort: 'high' },
    });
    api.bindSession.mockResolvedValue({ deferred: false, sessionId: 'different-session' });
    await expect(saveWorkerRuntime(localTarget, read, { ...read.effective, group: { type: 'route', id: 'demo-group' } },
      workerRuntimeFeatures(localTarget, modern), check)).rejects.toBeInstanceOf(WorkerRuntimePartial);
    expect(api.local.setModel).toHaveBeenCalledWith('worker-task', 'new-model', 'provider', undefined, { effort: 'high', fastMode: false });
    expect(api.commit).not.toHaveBeenCalled();
  });

  it('does not send any IPC when the request loses its scope before a write', async () => {
    const read = baseline();
    await expect(saveWorkerRuntime(remoteTarget, read, { ...read.effective, model: 'sol' },
      workerRuntimeFeatures(remoteTarget, modern), async () => { throw new WorkerRuntimeUnavailable('scope'); }))
      .rejects.toThrow('scope');
    expect(api.invoke).not.toHaveBeenCalled();
  });

  it('shows the pending source model without replacing the active runtime or a different selection', async () => {
    const selection = { type: 'route' as const, id: 'next' };
    const candidate = { agentKind: 'codex' as const, providerId: 'pool', model: 'new-model' };
    const route = { id: selection.id, name: 'Next', strategy: 'order' as const, candidates: [candidate],
      parent: { id: 'pool', name: 'Pool', model: 'new-model' } };
    const binding = { selection, routeName: route.name, pendingSwitch: true, isSourceRoute: true, autoSwitch: true };
    api.getSessionBinding.mockResolvedValue(binding);
    const read = await readWorkerRuntime(localTarget, team, current);
    expect(pendingWorkerRoute(read, { routes: [route] })).toEqual({ binding, model: 'new-model' });
    expect(read.pending?.model).toBe(settings.model);
    expect(read.effective.model).toBe(settings.model);
    expect(pendingWorkerRoute(read, { routes: [] })).toEqual({ binding, model: undefined });
    const disabled = { ...route, candidates: [{ ...candidate, off: true }] };
    expect(pendingWorkerRoute(read, { routes: [disabled] })?.model).toBeUndefined();
    expect(pendingWorkerRoute({ ...read, binding: { ...binding, pendingSwitch: false } }, { routes: [route] })).toBeUndefined();
    expect(pendingWorkerRoute({ ...read, binding: { ...binding, isSourceRoute: false } }, { routes: [route] }))
      .toEqual({ binding: { ...binding, isSourceRoute: false }, model: 'new-model' });
    expect(pendingWorkerRoute({ ...read, pending: read.effective }, { routes: [route] })).toBeUndefined();
  });

  it('resolves a pending custom route model only when every enabled candidate shares it', async () => {
    const selection = { type: 'route' as const, id: 'custom' };
    const candidate = { agentKind: 'pi' as const, providerId: 'cindy-ui-gateway', model: 'gpt-6-luna' };
    const route = { id: selection.id, name: 'QA Luna 低档路由', strategy: 'order' as const, candidates: [candidate] };
    const binding = { selection, routeName: route.name, pendingSwitch: true, autoSwitch: true };
    api.getSessionBinding.mockResolvedValue(binding);
    const read = await readWorkerRuntime(localTarget, team, current);
    expect(pendingWorkerRoute(read, { routes: [route] })).toEqual({ binding, model: 'gpt-6-luna' });
    expect(pendingWorkerRoute(read, { routes: [] })).toEqual({ binding, model: undefined });
    const mixed = { ...route, candidates: [candidate, { ...candidate, model: 'gpt-6.2-sol' }] };
    expect(pendingWorkerRoute(read, { routes: [mixed] })).toEqual({ binding, model: undefined });
    const disabled = { ...route, candidates: [{ ...candidate, off: true }] };
    expect(pendingWorkerRoute(read, { routes: [disabled] })).toEqual({ binding, model: undefined });
    const plugin = { agentKind: 'acp' as const, providerId: 'acp-plugin:demo:acp', model: 'plugin-model' };
    const acpOnly = { ...route, candidates: [plugin] };
    expect(pendingWorkerRoute(read, { routes: [acpOnly] })).toEqual({ binding, model: undefined });
    for (const candidates of [[plugin, candidate], [candidate, plugin]]) {
      expect(pendingWorkerRoute(read, { routes: [{ ...route, candidates }] })).toEqual({ binding, model: undefined });
    }
    const same = { ...route, candidates: [{ ...plugin, model: candidate.model }, candidate] };
    expect(pendingWorkerRoute(read, { routes: [same] })?.model).toBe(candidate.model);
    const pluginOff = { ...route, candidates: [{ ...plugin, off: true }, candidate] };
    expect(pendingWorkerRoute(read, { routes: [pluginOff] })?.model).toBe(candidate.model);
  });

  it('follows the route effort instead of the previous model effort when no route task effort is chosen', async () => {
    const read = baseline();
    const group = { type: 'route' as const, id: 'demo-group' };
    const route = { agentKind: 'codex' as const, providerId: 'provider', model: 'routed-model', effort: 'low' };
    api.resolve.mockResolvedValue({ outcome: 'routed', route });
    api.bindSession.mockResolvedValue({
      deferred: false, sessionId: 'worker-task', pickedKey: modelGroupCandidateKey(route), selection: group,
    });
    api.localSession.mockResolvedValue({ ...settings, model: 'routed-model', effort: 'low' });
    api.getSessionBinding.mockResolvedValue({ selection: group, routeName: 'Example', autoSwitch: false });
    await expect(saveWorkerRuntime(localTarget, read, {
      ...read.effective, group, effort: 'high', routeTaskEffort: null,
    }, workerRuntimeFeatures(localTarget, modern), check)).resolves.toMatchObject({
      decision: 'effective',
      selection: { model: 'routed-model', effort: 'low', group, routeTaskEffort: null },
    });
    expect(api.resolve).toHaveBeenCalledWith({ selection: group, context: {}, existingSession: true });
    expect(api.local.setModel).toHaveBeenCalledWith('worker-task', 'routed-model', 'provider', undefined, {
      effort: 'low', fastMode: false,
    });
    expect(api.bindSession).toHaveBeenCalledWith({
      sessionId: 'worker-task', selection: group, route: { agentKind: 'codex', providerId: 'provider', model: 'routed-model' },
      confirmBinding: true, taskEffort: false,
    });
  });

  it('passes an explicitly chosen route task effort to resolution and binding', async () => {
    const read = baseline();
    const group = { type: 'route' as const, id: 'demo-group' };
    const route = { agentKind: 'codex' as const, providerId: 'provider', model: 'routed-model', effort: 'xhigh' };
    api.resolve.mockResolvedValue({ outcome: 'routed', route });
    api.bindSession.mockResolvedValue({
      deferred: false, sessionId: 'worker-task', pickedKey: modelGroupCandidateKey(route), selection: group,
      taskEffort: true, taskEffortLevel: 'xhigh',
    });
    api.localSession.mockResolvedValue({ ...settings, model: 'routed-model', effort: 'xhigh' });
    api.getSessionBinding.mockResolvedValue({
      selection: group, routeName: 'Example', autoSwitch: false, taskEffort: true, taskEffortLevel: 'xhigh',
    });
    await expect(saveWorkerRuntime(localTarget, read, {
      ...read.effective, group, effort: 'high', routeTaskEffort: 'xhigh',
    }, workerRuntimeFeatures(localTarget, modern), check)).resolves.toMatchObject({
      decision: 'effective',
      selection: { model: 'routed-model', effort: 'xhigh', routeTaskEffort: 'xhigh', group },
    });
    expect(api.resolve).toHaveBeenCalledWith({
      selection: group, context: { effort: 'xhigh', taskEffort: true }, existingSession: true,
    });
    expect(api.bindSession).toHaveBeenCalledWith({
      sessionId: 'worker-task', selection: group, route: { agentKind: 'codex', providerId: 'provider', model: 'routed-model' },
      confirmBinding: true, taskEffort: true, taskEffortLevel: 'xhigh',
    });
  });

  it('defers a route choice without carrying the previous model effort as a task override', async () => {
    const hostTeam = { ...team, leadDeviceId: null };
    const group = { type: 'route' as const, id: 'demo-group' };
    api.localSession.mockResolvedValue({ ...settings, effort: 'low' });
    api.resolve.mockResolvedValue({
      outcome: 'routed', supportsDeferredSessionSelection: true,
      route: { agentKind: 'cc', model: 'routed-model', providerId: 'provider', effort: 'low', fastMode: false },
    });
    api.bindSession.mockImplementation(async ({ deferSelection }) => {
      api.getSessionBinding.mockResolvedValue({
        selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true,
        deferredEffort: deferSelection.effort,
      });
      return { deferred: true };
    });
    const before = await readWorkerRuntime(localTarget, hostTeam, current);
    await saveWorkerRuntime(localTarget, before, {
      ...before.effective, group, effort: 'high', routeTaskEffort: null,
    }, workerRuntimeFeatures(localTarget, null), check);
    expect(api.bindSession).toHaveBeenLastCalledWith({
      sessionId: 'worker-task', selection: group, deferSelection: {},
    });
    const pending = await readWorkerRuntime(localTarget, hostTeam, current);
    expect(pending.pending).toMatchObject({ group, effort: 'low', routeTaskEffort: null });
  });

  it('reads an existing route task effort from the binding and keeps it when other route options change', async () => {
    const hostTeam = { ...team, leadDeviceId: null };
    const group = { type: 'route' as const, id: 'demo-group' };
    const route = { agentKind: 'codex' as const, providerId: 'provider', model: 'routed-model' };
    api.localSession.mockResolvedValue({ ...settings, model: 'routed-model', effort: 'high' });
    api.getSessionBinding.mockResolvedValue({
      selection: group, routeName: 'Example', autoSwitch: false, taskEffort: true, taskEffortLevel: 'high',
    });
    const read = await readWorkerRuntime(localTarget, hostTeam, current);
    expect(read.effective).toMatchObject({ group, effort: 'high', routeTaskEffort: 'high' });
    api.resolve.mockResolvedValue({
      outcome: 'routed', route: { ...route, effort: 'high', fastMode: true },
    });
    api.bindSession.mockResolvedValue({
      deferred: false, sessionId: 'worker-task', pickedKey: modelGroupCandidateKey(route), selection: group,
      taskEffort: true, taskEffortLevel: 'high',
    });
    api.localSession.mockResolvedValue({ ...settings, model: 'routed-model', effort: 'high', fastMode: true });
    await expect(saveWorkerRuntime(localTarget, read, { ...read.effective, fastMode: true },
      workerRuntimeFeatures(localTarget, modern), check)).resolves.toMatchObject({
      decision: 'effective',
      selection: { routeTaskEffort: 'high', fastMode: true },
    });
    expect(api.resolve).toHaveBeenCalledWith({
      selection: group, context: { effort: 'high', taskEffort: true, fastMode: true }, existingSession: true,
    });
    expect(api.bindSession).toHaveBeenCalledWith(expect.objectContaining({
      confirmBinding: true, taskEffort: true, taskEffortLevel: 'high',
    }));
  });

  it.each([
    { model: 'nova-lite', providerId: 'provider', override: null },
    { model: 'nova', providerId: 'alternate', override: 'medium' },
  ] as const)('stages the first route pick for a new source on the same engine: $model / $providerId', async ({ model, providerId, override }) => {
    const hostTeam = { ...team, leadDeviceId: null };
    const group = { type: 'route' as const, id: 'drafting' };
    api.localSession.mockResolvedValue({ ...settings, agentKind: 'claude-code' });
    api.resolve.mockResolvedValue({
      outcome: 'routed', supportsDeferredSessionSelection: true, decisionId: 'preview',
      route: { agentKind: 'cc', model, providerId, effort: override ?? 'low' },
    });
    api.local.setModel.mockResolvedValue({ deferred: true, pendingUntilSend: true });
    api.bindSession.mockImplementation(async ({ selection, deferSelection }) => {
      if (!deferSelection) return undefined;
      api.getSessionBinding.mockResolvedValue({
        selection, routeName: 'Drafting', autoSwitch: false, pendingSwitch: true, deferredEffort: deferSelection.effort,
      });
      return { deferred: true };
    });
    const before = await readWorkerRuntime(localTarget, hostTeam, current);
    expect(before.pending).toBeNull();
    const write = await saveWorkerRuntime(localTarget, before, {
      ...before.effective, group, routeTaskEffort: override,
    }, workerRuntimeFeatures(localTarget, modern), check);
    const context = override ? { effort: override, taskEffort: true } : {};
    expect(api.bindSession).toHaveBeenCalledExactlyOnceWith({ sessionId: settings.id, selection: group, deferSelection: context });
    expect(api.local.setModel).not.toHaveBeenCalled();
    expect(api.local.switchSessionAgent).not.toHaveBeenCalled();
    expect(api.commit).not.toHaveBeenCalled();
    const after = await readWorkerRuntime(localTarget, hostTeam, current);
    expect(after.pending).toMatchObject({ group, routeTaskEffort: override });
    expect(confirmWorkerRuntimeWrite(after, write)).toBe('deferred');
  });

  it.each([
    { agentKind: 'codex', providerId: 'provider', model: 'nova' },
    { agentKind: 'acp', providerId: 'acp:example', model: 'plugin-model' },
  ] as const)('keeps immediate binding on the current $agentKind source', async ({ agentKind, providerId, model }) => {
    const group = { type: 'route' as const, id: 'drafting' };
    const route = { agentKind, providerId, model };
    api.localSession.mockResolvedValue({ ...settings, agentKind, providerId });
    const before = await readWorkerRuntime(localTarget, { ...team, leadDeviceId: null }, current);
    api.resolve.mockResolvedValue({
      outcome: 'routed', supportsDeferredSessionSelection: true, route: { ...route, effort: 'high' },
    });
    api.bindSession.mockResolvedValue({
      deferred: false, sessionId: settings.id, selection: group, pickedKey: modelGroupCandidateKey(route),
    });
    const write = await saveWorkerRuntime(localTarget, before, { ...before.effective, group },
      workerRuntimeFeatures(localTarget, modern), check);
    expect(write.decision).toBe('effective');
    expect(api.bindSession).toHaveBeenCalledExactlyOnceWith({
      sessionId: settings.id, selection: group, route, confirmBinding: true, taskEffort: false,
    });
  });

  it.each([
    { name: 'another account', current: 'account-A', target: 'account-B', staged: true },
    { name: 'an unknown current account', current: undefined, target: 'account-B', staged: true },
    { name: 'the same account', current: 'account-A', target: 'account-A', staged: false },
  ])('stages an ACP model group route unless its account matches the current binding ($name)', async ({ current: currentAccountId, target, staged }) => {
    const group = { type: 'route' as const, id: 'pool-route' };
    const route = { agentKind: 'acp' as const, providerId: 'acp-plugin:test:engine', model: 'plugin-model', accountId: target };
    const session = { ...settings, agentKind: 'acp', providerId: route.providerId, model: route.model } as unknown as Session;
    api.localSession.mockResolvedValue(session);
    api.getSessionBinding.mockResolvedValue({
      selection: group, routeName: 'Pool', autoSwitch: true,
      ...(currentAccountId ? { currentAccountId } : {}),
    });
    const read = await readWorkerRuntime(localTarget, { ...team, leadDeviceId: null }, current);
    api.resolve.mockResolvedValue({ outcome: 'routed', supportsDeferredSessionSelection: true, decisionId: 'choice', route });
    api.bindSession.mockImplementation(async ({ selection, deferSelection }) => deferSelection
      ? { deferred: true }
      : { deferred: false, sessionId: settings.id, selection, pickedKey: modelGroupCandidateKey(route) });
    api.commit.mockResolvedValue(true);
    const write = await saveWorkerRuntime(localTarget, read, { ...read.effective, group },
      workerRuntimeFeatures(localTarget, modern), check);
    if (staged) {
      expect(api.bindSession).toHaveBeenCalledExactlyOnceWith({ sessionId: settings.id, selection: group, deferSelection: {} });
      expect(write.decision).toBe('deferred');
    } else {
      expect(api.bindSession).toHaveBeenCalledExactlyOnceWith({
        sessionId: settings.id, selection: group, route, confirmBinding: true, taskEffort: false,
      });
      expect(write.decision).toBe('effective');
    }
  });

  it('stages a route over a pending model change instead of racing an agent switch intent', async () => {
    const hostTeam = { ...team, leadDeviceId: null };
    const group = { type: 'route' as const, id: 'demo-group' };
    api.localSession.mockResolvedValue({ ...settings, model: 'gpt-6.3-astra', effort: 'high' });
    api.local.getSessionAgentSwitchIntent.mockResolvedValue({
      targetAgentKind: 'codex', model: 'gpt-6.2-astra', providerId: 'provider', effort: 'high',
    });
    const before = await readWorkerRuntime(localTarget, hostTeam, current);
    expect(before.pending).toMatchObject({ model: 'gpt-6.2-astra', effort: 'high', group: null, routeTaskEffort: null });
    api.resolve.mockResolvedValue({
      outcome: 'routed', supportsDeferredSessionSelection: true,
      route: { agentKind: 'codex', providerId: 'provider', model: 'gpt-6.3-astra', effort: 'low', fastMode: false },
    });
    api.bindSession.mockImplementation(async ({ selection, deferSelection }) => {
      api.local.getSessionAgentSwitchIntent.mockResolvedValue(null);
      api.getSessionBinding.mockResolvedValue({
        selection, routeName: 'Example', autoSwitch: false, pendingSwitch: true,
        deferredEffort: deferSelection.effort,
      });
      return { deferred: true };
    });
    const write = await saveWorkerRuntime(localTarget, before, {
      ...before.pending!, group, effort: 'high', routeTaskEffort: null,
    }, workerRuntimeFeatures(localTarget, modern), check);
    expect(write).toMatchObject({
      decision: 'deferred',
      selection: { model: 'gpt-6.3-astra', effort: 'low', group, routeTaskEffort: null },
    });
    expect(api.bindSession).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'worker-task', selection: group, deferSelection: {},
    });
    expect(api.local.switchSessionAgent).not.toHaveBeenCalled();
    expect(api.local.setModel).not.toHaveBeenCalled();
    expect(api.local.setEffort).not.toHaveBeenCalled();
    const after = await readWorkerRuntime(localTarget, hostTeam, current);
    expect(after.binding).toMatchObject({ selection: group, pendingSwitch: true });
    expect(confirmWorkerRuntimeWrite(after, write)).toBe('deferred');
  });
});

describe('draft route effort selection', () => {
  const group = { type: 'route' as const, id: 'route-a' };
  const other = { type: 'route' as const, id: 'route-b' };

  it('does not turn the previous model effort into a route task override', () => {
    const base = workerRuntimeSelection(settings);
    expect(selectWorkerModelGroup(base, group)).toMatchObject({ effort: 'high', group, routeTaskEffort: null });
  });

  it('keeps or restores a route task override only for the same route', () => {
    const base = { ...workerRuntimeSelection(settings), group, routeTaskEffort: 'low' };
    expect(selectWorkerModelGroup(base, group)).toMatchObject({ routeTaskEffort: 'low' });
    expect(selectWorkerModelGroup(base, other)).toMatchObject({ group: other, routeTaskEffort: null });
    const switched = selectWorkerModelGroup(base, other);
    expect(selectWorkerModelGroup(switched, group, base)).toMatchObject({ group, routeTaskEffort: 'low' });
    expect(changeWorkerRouteTaskEffort(base, 'xhigh')).toMatchObject({ effort: 'high', routeTaskEffort: 'xhigh' });
    expect(changeWorkerRouteTaskEffort(base, null)).toMatchObject({ routeTaskEffort: null });
  });

  it('edits the plain model effort when no route is selected and keeps merged picks explicit', () => {
    const base = workerRuntimeSelection(settings);
    expect(changeWorkerRouteTaskEffort(base, 'low')).toMatchObject({ effort: 'low', routeTaskEffort: null });
    expect(pickWorkerMergedRoute(base, group, { effort: 'high', fastMode: true }))
      .toMatchObject({ group, effort: 'high', routeTaskEffort: null, fastMode: true });
    expect(pickWorkerMergedRoute(base, group, { effort: 'high', taskEffort: true }))
      .toMatchObject({ group, effort: 'high', routeTaskEffort: 'high' });
  });
});

function setupHook(target: WorkerRuntimeTarget = localTarget) {
  const observed = vi.fn();
  const access: WorkerRuntimeAccess = {
    key: 'test-route',
    observe: observed,
    async run(_member, active, _writing, operation) {
      const assertCurrent = () => { if (!active()) throw new WorkerRuntimeUnavailable('scope'); };
      return operation(target, target.deviceId ? team : { ...team, leadDeviceId: null }, assertCurrent, async () => {
        assertCurrent();
        return target.deviceId ? api.remoteSession() : api.localSession();
      });
    },
  };
  const view = renderHook(({ member }: { member: string }) => useExistingWorkerRuntime(access, member), {
    initialProps: { member: 'member' },
  });
  return { ...view, observed };
}

describe('pending worker model selection', () => {
  const staged = {
    agentKind: 'codex', model: 'staged', providerId: 'old-source', agentDeviceId: 'old-device',
    effort: 'low', fastMode: true,
  } as const;
  const runtimePending = { generation: 2, source: 'agent', profile: staged } as const;
  const choice = {
    targetAgentKind: 'codex', model: 'chosen', providerId: 'new-source', agentDeviceId: null,
    effort: 'medium', fastMode: false,
  } as const;

  it('reopens on the complete switch target and follows withdrawal and settlement separately from the active profile', async () => {
    api.localSession.mockResolvedValue({ ...settings, agentDeviceId: 'active-device', runtimePending });
    api.local.getSessionAgentSwitchIntent.mockResolvedValue(choice);
    const { result } = setupHook();
    await waitFor(() => expect(result.current.runtime?.model).toBe(choice.model));
    const chosen = {
      agentKind: 'codex', model: 'chosen', providerId: 'new-source', agentDeviceId: null,
      effort: 'medium', fastMode: false, group: null, routeTaskEffort: null,
    } as const;
    expect(result.current.runtime).toEqual(chosen);
    expect(confirmWorkerRuntimeWrite(result.current.loaded!.read, { decision: 'deferred', selection: chosen })).toBe('deferred');
    expect(result.current.loaded?.read.effective).toMatchObject({ model: settings.model, agentDeviceId: 'active-device' });
    expect(result.current.runtimeDirty).toBe(false);
    api.local.getSessionAgentSwitchIntent.mockResolvedValue(null);
    act(() => result.current.retryLoad());
    await waitFor(() => expect(result.current.runtime).toMatchObject(staged));
    api.localSession.mockResolvedValue(settings);
    act(() => result.current.retryLoad());
    await waitFor(() => expect(result.current.runtime?.model).toBe(settings.model));
    expect(result.current.loaded?.read.pending).toBeNull();
    api.localSession.mockResolvedValue({ ...settings, runtimeEffective: chosen });
    act(() => result.current.retryLoad());
    await waitFor(() => expect(result.current.loaded?.read.effective).toEqual(chosen));
    expect(result.current.loaded?.read.pending).toBeNull();
  });

  it('keeps omitted switch options at their defaults when a staged profile also exists', async () => {
    api.localSession.mockResolvedValue({ ...settings, fastMode: 'ultrafast', runtimePending });
    api.local.getSessionAgentSwitchIntent.mockResolvedValue({
      targetAgentKind: 'codex', model: 'chosen', providerId: 'new-source',
    });
    const { result } = setupHook();
    await waitFor(() => expect(result.current.runtime?.model).toBe('chosen'));
    const read = result.current.loaded!.read;
    expect(read.effective).toMatchObject({ effort: 'high', fastMode: 'ultrafast' });
    expect(result.current.runtime).toMatchObject({ effort: null, fastMode: false });
    const selection = { ...read.pending!, effort: null, fastMode: false };
    expect(confirmWorkerRuntimeWrite(read, { decision: 'deferred', selection })).toBe('deferred');
    expect(() => confirmWorkerRuntimeWrite(read, {
      decision: 'deferred', selection: { ...selection, effort: 'high' },
    })).toThrow('[CONFLICT]');
  });

  it('reads a preparing switch from the worker host without borrowing the staged device', async () => {
    api.invoke.mockImplementation(async (_device, channel) => {
      if (channel === 'local-db:sessions:get') return { ...settings, agentDeviceId: 'current-device', runtimePending };
      if (channel === 'maker:get-session-agent-switch-intent') return {
        targetAgentKind: 'pi', model: 'remote-choice', providerId: null, preparation: 'preparing', fastMode: 'ultrafast',
      };
      return null;
    });
    const read = await readWorkerRuntime(remoteTarget, team, current);
    expect(read.pending).toMatchObject({
      agentKind: 'pi', model: 'remote-choice', providerId: null, agentDeviceId: 'current-device', effort: null, fastMode: 'ultrafast',
    });
    expect(api.local.getSessionAgentSwitchIntent).not.toHaveBeenCalled();
  });

  it('falls back to the staged profile when preparation fails or the intent cannot be read', async () => {
    api.localSession.mockResolvedValue({ ...settings, runtimePending });
    api.local.getSessionAgentSwitchIntent.mockResolvedValueOnce({ ...choice, preparation: 'failed' })
      .mockRejectedValueOnce(new Error('unavailable'));
    const localTeam = { ...team, leadDeviceId: null };
    expect(await readWorkerRuntime(localTarget, localTeam, current)).toMatchObject({ pending: staged, intentKnown: true });
    expect(await readWorkerRuntime(localTarget, localTeam, current)).toMatchObject({ pending: staged, intentKnown: false });
  });

  it('keeps permission changes deferred while a failed engine switch is retained for retry', async () => {
    api.local.getSessionAgentSwitchIntent.mockResolvedValue({ ...choice, targetAgentKind: 'pi', preparation: 'failed' });
    const { result } = setupHook();
    await waitFor(() => expect(result.current.loaded).toBeDefined());
    act(() => result.current.changePermission('auto'));
    const sections = { runtime: false, permission: true };
    await act(async () => {
      expect(await result.current.validateSections(sections, () => true)).toBe('permission');
      expect(await result.current.saveSections(sections)).toEqual({ runtime: 'skipped', permission: 'deferred-engine', ok: false });
    });
    expect(api.local.setPermissionMode).not.toHaveBeenCalled();
    expect(result.current.permissionDirty).toBe(true);
    expect(result.current.permission).toBe('auto');
  });

  it.each(['conflicting', 'failed', 'unreadable'] as const)('retains a draft when the staged profile matches but the switch is %s', async scenario => {
    const { result } = setupHook();
    await waitFor(() => expect(result.current.loaded).toBeDefined());
    const wanted = { ...result.current.runtime!, model: 'wanted' };
    act(() => result.current.changeRuntime(wanted));
    api.local.setModel.mockImplementation(async () => {
      api.localSession.mockResolvedValue({ ...settings, runtimePending: { ...runtimePending, profile: wanted } });
      if (scenario === 'unreadable') api.local.getSessionAgentSwitchIntent.mockRejectedValue(new Error('unavailable'));
      else api.local.getSessionAgentSwitchIntent.mockResolvedValue(scenario === 'failed' ? { ...choice, preparation: 'failed' } : choice);
      return { deferred: true };
    });
    await act(() => result.current.saveSections({ runtime: true, permission: false }));
    expect(result.current.runtimeFeedback).toEqual({
      error: scenario === 'unreadable' ? new WorkerRuntimeUnavailable('loadFailed') : new Error('[CONFLICT]'),
    });
    expect(result.current.runtimeDirty).toBe(true);
    expect(result.current.runtime).toEqual(wanted);
    expect(result.current.loaded?.read.pending?.model).toBe(scenario === 'conflicting' ? choice.model : wanted.model);
  });
});

it('rejects validation and saves while the newly selected member is still loading', async () => {
  const { result, rerender } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, model: 'old-draft' });
    result.current.changePermission('auto');
  });
  const load = Promise.withResolvers<Session>();
  api.localSession.mockReturnValueOnce(load.promise);
  rerender({ member: 'another-member' });
  expect(result.current.loading).toBe(true);
  const reads = api.localSession.mock.calls.length;
  const both = { runtime: true, permission: true };
  const permissionOnly = { runtime: false, permission: true };
  await act(async () => {
    expect(await result.current.validateSections(both, () => true)).toBe('stale');
    expect(await result.current.saveSections(both)).toEqual({ runtime: 'stale', permission: 'stale', ok: false });
    expect(await result.current.saveSections(permissionOnly)).toEqual({ runtime: 'skipped', permission: 'stale', ok: false });
  });
  expect(api.localSession).toHaveBeenCalledTimes(reads);
  expect(api.local.setModel).not.toHaveBeenCalled();
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
  await act(async () => load.resolve(settings));
});

it('preserves an independent model draft when full access is saved', async () => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, model: 'alternate-model' });
    result.current.changePermission('bypassPermissions');
  });
  api.local.setPermissionMode.mockImplementation(async () => {
    api.localSession.mockResolvedValue({ ...settings, permissionMode: 'bypassPermissions' });
  });
  await act(() => result.current.saveSections({ runtime: false, permission: true }));
  expect(api.local.setPermissionMode).toHaveBeenCalledOnce();
  expect(api.local.setPermissionMode).toHaveBeenCalledWith('worker-task', 'bypassPermissions');
  expect(result.current.permissionFeedback).toEqual({ result: 'effective' });
  expect(result.current.runtimeDirty).toBe(true);
  await act(() => result.current.saveSections({ runtime: false, permission: true }));
  expect(api.local.setPermissionMode).toHaveBeenCalledOnce();
  expect(api.local.setModel).not.toHaveBeenCalled();
});

it('requires a fresh permission selection when the host mode changes before saving Full access', async () => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changePermission('bypassPermissions'));
  api.localSession.mockResolvedValue({ ...settings, permissionMode: 'auto' });
  await act(() => result.current.saveSections({ runtime: false, permission: true }));
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
  expect(result.current.permissionDirty).toBe(true);
  expect(result.current.permissionFeedback).toEqual({ error: new Error('[CONFLICT]') });
});

it('saves permissions on the remote task host without requiring relocation capabilities', async () => {
  const { result } = setupHook(remoteTarget);
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  api.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:sessions:get') return api.remoteSession();
    if (channel === 'maker:set-permission-mode') api.remoteSession.mockResolvedValue({ ...settings, permissionMode: 'auto' });
    return null;
  });
  act(() => result.current.changePermission('auto'));
  await act(() => result.current.saveSections({ runtime: false, permission: true }));
  expect(api.invoke).toHaveBeenCalledWith('lead-computer', 'maker:set-permission-mode', ['worker-task', 'auto']);
  expect(result.current.permissionFeedback).toEqual({ result: 'effective' });
  expect(workerRuntimeFeatures(remoteTarget, modern).relocate).toBe(false);
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
});

it('resolves a model group on a remote task host using that host’s own providers', async () => {
  const group = { type: 'route' as const, id: 'local-group' };
  const route = { agentKind: 'codex' as const, providerId: 'local-provider', model: 'local-model', effort: 'high' };
  let task: Session = { ...settings };
  let binding: Record<string, unknown> | null = null;
  api.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'local-db:sessions:get') return task;
    if (channel === 'maker:get-capabilities') return modern;
    if (channel === 'maker:get-session-agent-switch-intent') return null;
    if (channel === 'model-groups:get-session-binding') return binding;
    if (channel === 'model-groups:resolve') {
      const request = args[0] as { remoteInvocableOnly?: boolean };
      return request.remoteInvocableOnly
        ? { outcome: 'unavailable', groupName: 'Local', trace: [] }
        : { outcome: 'routed', route, supportsDeferredSessionSelection: false };
    }
    if (channel === 'maker:set-model') {
      task = { ...task, model: route.model, providerId: route.providerId, effort: route.effort };
      return { deferred: false };
    }
    if (channel === 'model-groups:bind-session') {
      binding = { selection: group, routeName: 'Local', autoSwitch: false };
      return { deferred: false, sessionId: 'worker-task', selection: group, pickedKey: modelGroupCandidateKey(route) };
    }
    return null;
  });
  const { result } = setupHook(remoteTarget);
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changeRuntime(selectWorkerModelGroup(result.current.runtime!, group)));
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(result.current.runtimeFeedback).toEqual({ result: 'effective' });
  expect(result.current.runtimeDirty).toBe(false);
  expect(task).toMatchObject({ model: 'local-model', providerId: 'local-provider' });
  expect(api.invoke.mock.calls.find(([, channel]) => channel === 'model-groups:resolve')?.[2])
    .toEqual([{ selection: group, context: {}, existingSession: true }]);
});

it('saves same-engine model changes before permissions and only retries the failed section', async () => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, model: 'wanted-model' });
    result.current.changePermission('auto');
  });
  api.local.setModel.mockImplementation(async () => {
    api.localSession.mockResolvedValue({ ...settings, model: 'wanted-model' });
    return { deferred: false, contextWindowConfirmationRequired: false };
  });
  api.local.setPermissionMode.mockRejectedValueOnce(new Error('permission unavailable'));
  await act(async () => {
    expect(await result.current.saveSections({ runtime: true, permission: true }))
      .toEqual({ runtime: 'effective', permission: 'failed', ok: false });
  });
  expect(api.local.setModel.mock.invocationCallOrder[0]).toBeLessThan(api.local.setPermissionMode.mock.invocationCallOrder[0]);
  expect(result.current.runtimeDirty).toBe(false);
  expect(result.current.permissionDirty).toBe(true);
  api.local.setPermissionMode.mockImplementation(async () => {
    api.localSession.mockResolvedValue({ ...settings, model: 'wanted-model', permissionMode: 'auto' });
  });
  await act(async () => {
    expect(await result.current.saveSections({ runtime: false, permission: true }))
      .toEqual({ runtime: 'skipped', permission: 'effective', ok: true });
  });
  expect(api.local.setModel).toHaveBeenCalledOnce();
  expect(result.current.permissionDirty).toBe(false);
});

it.each([
  { providerId: null, combined: true },
  { providerId: 'openai', combined: true },
  { providerId: null, combined: false },
])('saves permission with a pending Codex model (from $providerId, combined: $combined)', async ({ providerId, combined }) => {
  const original = { ...settings, providerId, permissionMode: 'auto' as const };
  const pending = { targetAgentKind: 'codex', model: 'wanted-model', providerId: 'openai' };
  api.localSession.mockResolvedValue(original);
  if (!combined) api.local.getSessionAgentSwitchIntent.mockResolvedValue(pending);
  api.local.setModel.mockImplementation(async () => {
    api.local.getSessionAgentSwitchIntent.mockResolvedValue(pending);
    return { deferred: true, pendingUntilSend: true };
  });
  api.local.setPermissionMode.mockImplementation(async () => {
    api.localSession.mockResolvedValue({ ...original, permissionMode: 'ask' });
  });
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    if (combined) result.current.changeRuntime({ ...result.current.runtime!, model: pending.model, providerId: pending.providerId });
    result.current.changePermission('ask');
  });
  const sections = { runtime: combined, permission: true };
  await act(async () => {
    expect(await result.current.validateSections(sections, () => true)).toBe('ready');
    expect(await result.current.saveSections(sections))
      .toEqual({ runtime: combined ? 'deferred' : 'skipped', permission: 'effective', ok: true });
  });
  expect(api.local.switchSessionAgent).not.toHaveBeenCalled();
  expect(api.local.setModel).toHaveBeenCalledTimes(combined ? 1 : 0);
  expect(api.local.setPermissionMode).toHaveBeenCalledExactlyOnceWith('worker-task', 'ask');
  expect(result.current.loaded?.read).toMatchObject({
    session: { permissionMode: 'ask' },
    effective: { model: settings.model, providerId },
    pending: { model: pending.model, providerId: pending.providerId },
  });
  expect(result.current.permissionDirty).toBe(false);
  expect(result.current.runtimeDirty).toBe(false);
});

it.each(['preflight', 'before write'])('rejects a concurrent effective provider change at %s', async stage => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changePermission('bypassPermissions'));
  const sections = { runtime: false, permission: true };
  if (stage === 'before write') api.localSession.mockResolvedValueOnce(settings);
  api.localSession.mockResolvedValue({ ...settings, providerId: 'other' });
  await act(async () => {
    if (stage === 'preflight') expect(await result.current.validateSections(sections, () => true)).toBe('permission');
    else expect(await result.current.saveSections(sections)).toMatchObject({ permission: 'failed', ok: false });
  });
  expect(result.current.permissionFeedback).toEqual({ error: new Error('[CONFLICT]') });
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
});

it.each([
  { change: 'permission', deferred: true },
  { change: 'provider', deferred: true },
  { change: 'permission', deferred: false },
])('preserves concurrent $change changes during a combined save (deferred: $deferred)', async ({ change, deferred }) => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  const next = { ...result.current.runtime!, providerId: 'chosen', model: 'new-model' };
  act(() => {
    result.current.changeRuntime(next);
    result.current.changePermission('bypassPermissions');
  });
  api.local.setModel.mockImplementation(async () => {
    if (deferred) api.local.getSessionAgentSwitchIntent.mockResolvedValue({
      targetAgentKind: next.agentKind, model: next.model, providerId: next.providerId,
    });
    api.localSession.mockResolvedValue({
      ...settings, ...(!deferred && { model: next.model, providerId: next.providerId }),
      ...(change === 'permission' ? { permissionMode: 'auto' } : { providerId: 'concurrent' }),
    });
    return { deferred };
  });
  const both = { runtime: true, permission: true };
  await act(async () => {
    expect(await result.current.validateSections(both, () => true)).toBe('ready');
    expect(await result.current.saveSections(both))
      .toEqual({ runtime: deferred ? 'deferred' : 'effective', permission: 'failed', ok: false });
  });
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
  expect(result.current.permissionFeedback).toEqual({ error: new Error('[CONFLICT]') });
  expect(result.current.permissionDirty).toBe(true);
  expect(result.current.runtimeDirty).toBe(false);
});

it.each([
  { agentKind: 'codex', agentDeviceId: 'other-computer', providerId: settings.providerId },
  { agentKind: 'acp', agentDeviceId: null, providerId: 'acp-plugin:other' },
] as const)('holds permission during a pending $agentKind location change', async pending => {
  api.localSession.mockResolvedValue({ ...settings, agentKind: pending.agentKind });
  api.local.getSessionAgentSwitchIntent.mockResolvedValue({ ...pending, targetAgentKind: pending.agentKind, model: 'next' });
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changePermission('auto'));
  const sections = { runtime: false, permission: true };
  await act(async () => {
    expect(await result.current.validateSections(sections, () => true)).toBe('permission');
    expect(await result.current.saveSections(sections)).toMatchObject({ permission: 'deferred-engine', ok: false });
  });
  expect(result.current.permissionDirty).toBe(true);
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
});

it.each(['effective', 'deferred'] as const)('retains permission for explicit review after an %s engine switch', async decision => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, agentKind: 'pi', model: 'demo-pi' });
    result.current.changePermission('auto');
  });
  api.local.switchSessionAgent.mockImplementation(async () => {
    if (decision === 'effective') api.localSession.mockResolvedValue({ ...settings, agentKind: 'pi', model: 'demo-pi' });
    else api.local.getSessionAgentSwitchIntent.mockResolvedValue({
      targetAgentKind: 'pi', model: 'demo-pi', providerId: settings.providerId, effort: settings.effort, fastMode: false,
    });
    return { switched: decision === 'effective', deferred: decision === 'deferred', engineReady: true };
  });
  await act(async () => {
    expect(await result.current.saveSections({ runtime: true, permission: true }))
      .toEqual({ runtime: decision, permission: 'deferred-engine', ok: false });
  });
  expect(api.local.switchSessionAgent).toHaveBeenCalledOnce();
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
  expect(result.current.runtimeDirty).toBe(false);
  expect(result.current.permissionDirty).toBe(true);
  expect(result.current.permissionFeedback).toEqual({ result: 'deferred-engine' });
});

it('retains a runtime draft after the host rejects it and preserves the permission draft', async () => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, model: 'alternate-model' });
    result.current.changePermission('auto');
  });
  api.local.setModel.mockRejectedValue(new Error('[SESSION_RUNNING] worker running'));
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(result.current.runtimeFeedback).toEqual({ error: expect.any(Error) });
  expect(result.current.runtime?.model).toBe('alternate-model');
  expect(result.current.permission).toBe('auto');
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
});

it.each(['set-model', 'switch-agent'] as const)('keeps the runtime draft when %s requires context confirmation', async channel => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  const next = { ...result.current.runtime!, model: 'smaller-model', agentKind: channel === 'switch-agent' ? 'pi' as const : 'codex' as const };
  act(() => result.current.changeRuntime(next));
  const write = channel === 'switch-agent' ? api.local.switchSessionAgent : api.local.setModel;
  write.mockResolvedValue({ deferred: false, contextWindowConfirmationRequired: 100000 });
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(write).toHaveBeenCalledOnce();
  expect(result.current.runtimeDirty).toBe(true);
  expect(result.current.runtime).toEqual(next);
  expect(result.current.runtimeFeedback).toEqual({ error: expect.any(WorkerRuntimeContextConfirmationRequired) });
});

it.each(['effective', 'matching pending', 'other pending', 'unchanged'] as const)('checks readback before clearing the runtime draft: %s', async scenario => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changeRuntime({ ...result.current.runtime!, model: 'wanted-model' }));
  api.local.setModel.mockImplementation(async () => {
    if (scenario === 'effective') api.localSession.mockResolvedValue({ ...settings, model: 'wanted-model' });
    if (scenario === 'matching pending' || scenario === 'other pending') {
      api.local.getSessionAgentSwitchIntent.mockResolvedValue({
        targetAgentKind: 'codex', providerId: 'provider', model: scenario === 'matching pending' ? 'wanted-model' : 'other-model',
      });
    }
    return { deferred: scenario.endsWith('pending'), contextWindowConfirmationRequired: scenario === 'effective' ? false : undefined };
  });
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  const applied = scenario === 'effective' || scenario === 'matching pending';
  expect(result.current.runtimeDirty).toBe(!applied);
  expect(result.current.runtime?.model).toBe('wanted-model');
  expect(result.current.runtimeFeedback).toEqual(applied
    ? { result: scenario === 'effective' ? 'effective' : 'deferred' }
    : { error: expect.any(Error) });
});

it('keeps the draft when the requested current model still has a conflicting switch pending', async () => {
  api.local.getSessionAgentSwitchIntent.mockResolvedValue({
    targetAgentKind: 'codex', model: 'other-model', providerId: settings.providerId,
  });
  api.local.switchSessionAgent.mockResolvedValue({ switched: false, deferred: true, engineReady: true });
  const { result } = setupHook();
  await waitFor(() => expect(result.current.runtime?.model).toBe('other-model'));
  act(() => result.current.changeRuntime(workerRuntimeSelection(settings)));
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(api.local.switchSessionAgent).toHaveBeenCalledOnce();
  expect(result.current.runtime?.model).toBe(settings.model);
  expect(result.current.runtimeDirty).toBe(true);
  expect(result.current.runtimeFeedback).toEqual({ error: new Error('[CONFLICT]') });
});

it.each([
  { effort: 'low', fastMode: true, matches: false },
  { effort: 'high', fastMode: undefined, matches: false },
  { effort: 'high', fastMode: true, matches: true },
] as const)('checks staged group effort and Fast before accepting an otherwise matching pending profile: %j', ({ effort, fastMode, matches }) => {
  const read = baseline();
  const group = { type: 'route' as const, id: 'demo-group' };
  const selection = { ...read.effective, group, effort: 'high', fastMode: true };
  const confirm = () => confirmWorkerRuntimeWrite({
    ...read, pending: selection, binding: {
      selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true,
      deferredEffort: effort, deferredFastMode: fastMode,
    },
  }, { decision: 'deferred', selection, stagedGroup: { effort: 'high', fastMode: true } });
  if (matches) expect(confirm()).toBe('deferred');
  else expect(confirm).toThrow('[CONFLICT]');
});

it.each([
  { deferredFastMode: undefined, pendingFastMode: true, matches: false },
  { deferredFastMode: undefined, pendingFastMode: 'ultrafast', matches: false },
  { deferredFastMode: true, pendingFastMode: false, matches: false },
  { deferredFastMode: false, pendingFastMode: false, matches: true },
] as const)('rejects confirming staged fastMode=false when pending readback still has Fast enabled or omits deferredFastMode: %j', ({ deferredFastMode, pendingFastMode, matches }) => {
  const read = baseline();
  const group = { type: 'route' as const, id: 'demo-group' };
  const selection = { ...read.effective, group, effort: 'high', fastMode: false as const };
  const confirm = () => confirmWorkerRuntimeWrite({
    ...read,
    effective: { ...read.effective, fastMode: true },
    pending: { ...selection, fastMode: pendingFastMode },
    binding: {
      selection: group,
      routeName: 'Example',
      autoSwitch: false,
      pendingSwitch: true,
      deferredEffort: 'high',
      ...(deferredFastMode !== undefined ? { deferredFastMode } : {}),
    },
  }, { decision: 'deferred', selection, stagedGroup: { effort: 'high', fastMode: false } });
  if (matches) expect(confirm()).toBe('deferred');
  else expect(confirm).toThrow('[CONFLICT]');
});

it('preserves a staged group’s Fast choice when only its effort is edited after readback', async () => {
  const hostTeam = { ...team, leadDeviceId: null };
  const group = { type: 'route' as const, id: 'demo-group' };
  api.localSession.mockResolvedValue({ ...settings, effort: 'low' });
  api.resolve.mockResolvedValue({
    outcome: 'routed', supportsDeferredSessionSelection: true,
    route: { agentKind: 'cc', model: 'routed-model', providerId: 'provider', effort: 'high', fastMode: true },
  });
  api.bindSession.mockImplementation(async ({ deferSelection }) => {
    api.getSessionBinding.mockResolvedValue({
      selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true,
      deferredEffort: deferSelection.effort,
      deferredFastMode: deferSelection.fastMode || undefined,
    });
    return { deferred: true };
  });
  const before = await readWorkerRuntime(localTarget, hostTeam, current);
  await saveWorkerRuntime(localTarget, before, { ...before.effective, group, effort: 'high', routeTaskEffort: 'high', fastMode: true },
    workerRuntimeFeatures(localTarget, null), check);
  const pending = await readWorkerRuntime(localTarget, hostTeam, current);
  expect(pending.effective).toMatchObject({ effort: 'low', fastMode: false });
  expect(pending.pending).toMatchObject({ group, effort: 'high', fastMode: true, routeTaskEffort: 'high' });
  await saveWorkerRuntime(localTarget, pending, { ...pending.pending!, effort: 'medium', routeTaskEffort: 'medium' },
    workerRuntimeFeatures(localTarget, null), check);
  expect(api.bindSession).toHaveBeenLastCalledWith({
    sessionId: 'worker-task', selection: group, deferSelection: { effort: 'medium', taskEffort: true, fastMode: true },
  });
});

it('keeps the current Fast fallback when the deferred route has no projected speed override', async () => {
  const group = { type: 'route' as const, id: 'demo-group' };
  api.localSession.mockResolvedValue({ ...settings, fastMode: 'ultrafast' });
  api.getSessionBinding.mockResolvedValue({ selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true });
  const read = await readWorkerRuntime(localTarget, { ...team, leadDeviceId: null }, current);
  expect(read.pending).toMatchObject({ group, effort: settings.effort, fastMode: 'ultrafast' });
});

it.each([
  { label: 'effective fastMode', effectiveFast: true as const, pendingFast: false as const, deferredFast: undefined },
  { label: 'effective ultrafast', effectiveFast: 'ultrafast' as const, pendingFast: false as const, deferredFast: undefined },
  { label: 'pending fastMode', effectiveFast: false as const, pendingFast: true as const, deferredFast: undefined },
  { label: 'binding deferredFastMode', effectiveFast: false as const, pendingFast: false as const, deferredFast: true as const },
])('stages explicit fastMode: false on deferred model-group save when turning off $label', async ({ effectiveFast, pendingFast, deferredFast }) => {
  const group = { type: 'route' as const, id: 'demo-group' };
  const base = baseline();
  const read: WorkerRuntimeRead = {
    ...base,
    effective: { ...base.effective, fastMode: effectiveFast },
    pending: pendingFast ? { ...base.effective, model: 'staged-model', fastMode: pendingFast } : null,
    binding: deferredFast ? {
      selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true, deferredFastMode: deferredFast,
    } : null,
  };
  api.resolve.mockResolvedValue({
    outcome: 'routed', supportsDeferredSessionSelection: true,
    route: { agentKind: 'cc', model: 'routed-model', providerId: 'provider', effort: 'low', fastMode: false },
  });
  api.bindSession.mockResolvedValue({ deferred: true });

  const write = await saveWorkerRuntime(localTarget, read, {
    ...read.effective, group, routeTaskEffort: null, fastMode: false,
  }, workerRuntimeFeatures(localTarget, modern), check);

  expect(api.bindSession).toHaveBeenCalledExactlyOnceWith({
    sessionId: 'worker-task', selection: group, deferSelection: { fastMode: false },
  });
  expect(write).toMatchObject({
    decision: 'deferred',
    stagedGroup: { fastMode: false },
  });
  expect(confirmWorkerRuntimeWrite({
    ...read,
    binding: { selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true, deferredFastMode: false },
  }, write)).toBe('deferred');
  expect(() => confirmWorkerRuntimeWrite({
    ...read,
    binding: { selection: group, routeName: 'Example', autoSwitch: false, pendingSwitch: true, deferredFastMode: true },
  }, write)).toThrow('[CONFLICT]');
});

it('preserves explicit Fast-off across save, projected binding readback, and a later effort edit', async () => {
  const hostTeam = { ...team, leadDeviceId: null };
  const group = { type: 'route' as const, id: 'demo-group' };
  api.localSession.mockResolvedValue({ ...settings, effort: 'low', fastMode: true });
  api.resolve.mockResolvedValue({
    outcome: 'routed', supportsDeferredSessionSelection: true,
    route: { agentKind: 'cc', model: 'routed-model', providerId: 'provider', effort: 'high', fastMode: false },
  });
  api.bindSession.mockImplementation(async ({ deferSelection }) => {
    api.getSessionBinding.mockResolvedValue({
      selection: group,
      routeName: 'Example',
      autoSwitch: false,
      pendingSwitch: true,
      ...(deferSelection.effort ? { deferredEffort: deferSelection.effort } : {}),
      ...(deferSelection.fastMode !== undefined ? { deferredFastMode: deferSelection.fastMode } : {}),
    });
    return { deferred: true };
  });

  const before = await readWorkerRuntime(localTarget, hostTeam, current);
  expect(before.effective.fastMode).toBe(true);
  const firstWrite = await saveWorkerRuntime(
    localTarget,
    before,
    { ...before.effective, group, routeTaskEffort: null, fastMode: false },
    workerRuntimeFeatures(localTarget, null),
    check,
  );
  expect(api.bindSession).toHaveBeenLastCalledWith({
    sessionId: 'worker-task', selection: group, deferSelection: { fastMode: false },
  });
  const afterRead = await readWorkerRuntime(localTarget, hostTeam, current);
  expect(confirmWorkerRuntimeWrite(afterRead, firstWrite)).toBe('deferred');
  expect(afterRead.pending).toMatchObject({ group, fastMode: false });

  await saveWorkerRuntime(
    localTarget,
    afterRead,
    { ...afterRead.pending!, effort: 'medium', routeTaskEffort: 'medium' },
    workerRuntimeFeatures(localTarget, null),
    check,
  );
  expect(api.bindSession).toHaveBeenLastCalledWith({
    sessionId: 'worker-task',
    selection: group,
    deferSelection: { effort: 'medium', taskEffort: true, fastMode: false },
  });
});

it('accepts a staged group that has already taken effect and rejects conflicting profiles', () => {
  const read = baseline();
  const group = { type: 'route' as const, id: 'demo-group' };
  const selection = { ...read.effective, group, effort: 'high', fastMode: true };
  const binding = { selection: group, routeName: 'Example', autoSwitch: false };
  const write = { decision: 'deferred' as const, selection, stagedGroup: { effort: 'high', fastMode: true } };
  expect(confirmWorkerRuntimeWrite({ ...read, effective: selection, binding }, write)).toBe('effective');
  expect(() => confirmWorkerRuntimeWrite({
    ...read, effective: { ...selection, fastMode: false }, binding,
  }, write)).toThrow('[CONFLICT]');
  expect(() => confirmWorkerRuntimeWrite({
    ...read, effective: selection, pending: { ...selection, effort: 'low' }, binding,
  }, write)).toThrow('[CONFLICT]');
});

it.each([localTarget, remoteTarget])('keeps a model group draft when the binding succeeds but commit is false on $deviceId', async target => {
  const { result } = setupHook(target);
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  const selection = { type: 'route' as const, id: 'demo-group' };
  const route = { agentKind: 'codex' as const, providerId: 'provider', model: 'routed-model', effort: 'high' };
  const resolved = { outcome: 'routed', decisionId: 'decision', route };
  const commit = vi.fn(async () => false);
  const bound = {
    deferred: false, sessionId: 'worker-task', pickedKey: modelGroupCandidateKey(route), selection,
  };
  const readSession = vi.fn(async () => settings);
  const bind = vi.fn(async () => {
    readSession.mockResolvedValue({ ...settings, model: 'routed-model' });
    api.getSessionBinding.mockResolvedValue({ selection });
    return bound;
  });
  api.localSession.mockImplementation(readSession);
  api.remoteSession.mockImplementation(readSession);
  api.resolve.mockResolvedValue(resolved);
  api.bindSession.mockImplementation(bind);
  api.commit.mockImplementation(commit);
  api.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:sessions:get') return readSession();
    if (channel === 'maker:get-capabilities') return modern;
    if (channel === 'model-groups:resolve') return resolved;
    if (channel === 'model-groups:bind-session') return bind();
    if (channel === 'model-groups:commit') return commit();
    if (channel === 'model-groups:get-session-binding') return api.getSessionBinding();
    return null;
  });
  act(() => result.current.changeRuntime({ ...result.current.runtime!, group: selection }));
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(bind).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
  expect(result.current.runtimeDirty).toBe(true);
  expect(result.current.runtime?.group).toEqual(selection);
  expect(result.current.runtimeFeedback).toEqual({ error: expect.any(WorkerRuntimePartial) });
});

it.each([null, {}, { ok: false }])('refuses model writes for an invalid remote capabilities reply: %j', async caps => {
  api.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:sessions:get') return api.remoteSession();
    if (channel === 'maker:get-capabilities') return caps;
    return null;
  });
  const { result } = setupHook(remoteTarget);
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changeRuntime({ ...result.current.runtime!, model: 'new-model' }));
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(api.invoke.mock.calls.map(call => call[1])).not.toContain('maker:set-model');
  expect(result.current.runtimeDirty).toBe(true);
  expect(result.current.runtimeFeedback).toEqual({ error: expect.objectContaining({ reason: 'loadFailed' }) });
});

it('writes the legacy model selection when the remote capability shape is valid without optional flags', async () => {
  api.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'local-db:sessions:get') return api.remoteSession();
    if (channel === 'maker:get-capabilities') return Object.freeze({ availableModels: [], effortLevels: [], permissionModes: [], hasFastMode: false });
    if (channel === 'maker:set-model') api.remoteSession.mockResolvedValue({ ...settings, model: 'legacy-model' });
    return null;
  });
  const { result } = setupHook(remoteTarget);
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => result.current.changeRuntime({ ...result.current.runtime!, model: 'legacy-model' }));
  await act(() => result.current.saveSections({ runtime: true, permission: false }));
  expect(api.invoke).toHaveBeenCalledWith('lead-computer', 'maker:set-model', ['worker-task', 'legacy-model', 'provider']);
  expect(result.current.runtimeFeedback).toEqual({ result: 'effective' });
});

it('discards one section without clearing the other section’s draft', async () => {
  const { result } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, model: 'new-model' });
    result.current.changePermission('auto');
  });
  act(() => result.current.discardRuntime());
  expect(result.current.runtimeDirty).toBe(false);
  expect(result.current.permissionDirty).toBe(true);
  act(() => {
    result.current.changeRuntime({ ...result.current.runtime!, model: 'new-model' });
    result.current.discardPermission();
  });
  expect(result.current.runtimeDirty).toBe(true);
  expect(result.current.permissionDirty).toBe(false);
});

it('ignores late configuration and aborts a permission write after switching the account or member', async () => {
  const { result, rerender, observed } = setupHook();
  await waitFor(() => expect(result.current.loaded).toBeDefined());
  const sessionRead = Promise.withResolvers<typeof settings>();
  api.localSession.mockReturnValueOnce(sessionRead.promise);
  act(() => result.current.changePermission('bypassPermissions'));
  let pending: ReturnType<typeof result.current.saveSections>;
  act(() => { pending = result.current.saveSections({ runtime: false, permission: true }); });
  await waitFor(() => expect(result.current.saving).toBe('permission'));
  act(() => {
    setDataOwnerGeneration('different-account');
    rerender({ member: 'different-worker' });
  });
  await act(async () => { sessionRead.resolve(settings); await pending; });
  expect(api.local.setPermissionMode).not.toHaveBeenCalled();
  expect(result.current.permissionDirty).toBe(false);
  expect(getDataOwnerGeneration().dataOwnerId).toBe('different-account');
  expect(observed.mock.calls.at(-1)?.[0]).toBe('different-worker');
});
