import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import ts from 'typescript';
import { PluginTaskError } from '../pluginTaskService.js';
import { readPluginTaskMessages } from '../pluginTaskMessagesCore.js';
import { getPluginTaskTeam, openPluginTask } from '../pluginTaskCore.js';
import { getOrcaWorkspaceInfoReadOnly } from '../orcaDiagnostics.js';
import type { CurrentDbClientSnapshot } from '../../localDb/client/current.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import type { PluginTaskRoute } from '../../../shared/pluginTasks.js';
import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import { resolvePluginWorkerDirectory } from '../pluginWorkerDirectory.js';
import { pluginTaskRouteAttempts, pluginTaskSelectionIsOpen } from '../pluginTaskDefaultRoute.js';

import { createSessionExecutionResolver } from '../sessionExecutionSelection';
import { createGhostProductionCallbacks } from '../../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { clampPluginTaskPermissionMode } from '../../cindy-brain/pluginTaskPrefsStore.js';
import {
  applyPluginTaskModelRoute,
  resolvePluginTaskReadRoute,
  resolveRemotePluginTaskRoute,
  savedPluginTaskRemoteRoute,
} from '../pluginTaskModelRoute.js';
import { readDeviceProviderViews } from '../../remote-agent/controller/deviceCatalog.js';
import { builtinAgentKindOrNull } from '../../maker-host/engineKind.js';
import * as sessionAgentSwitch from '../sessionAgentSwitchHandler.js';
import { getSessionRuntimeControlSnapshot } from '../sessionRuntimeControl.js';
import { createSessionControlService, type SessionControlServiceDeps } from '../sessionControlService.js';
import { createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter.js';

const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');

it.each(['other-computer', 'share:provider'])('admits %s only against its authorized live catalog and axes', async agentDeviceId => {
  const route: PluginTaskRoute = { agentKind: 'codex', providerId: 'same', model: 'model', effort: 'high', fastMode: false, agentDeviceId };
  const provider = { id: 'same', name: 'Provider', source: 'user', connected: true,
    remoteInvocationEnabled: true, agents: ['codex'], routing: { codex: {} },
    models: { codex: [{ id: 'model', efforts: ['high'], supportsFastMode: false }] } };
  let authorized = true;
  const invoke = vi.fn(async () => ({ ok: true, result: { providers: authorized ? [provider] : [] } }));
  const deps = { assertCurrent: vi.fn(), readProviders: (id: string) => readDeviceProviderViews(invoke, id) };
  expect(await resolveRemotePluginTaskRoute(route, deps)).toEqual(route);
  expect(invoke).toHaveBeenLastCalledWith(agentDeviceId, 'maker:provider:list', expect.any(Array));
  for (const changed of [{ providerId: 'other' }, { model: 'other' }, { effort: 'low' }, { fastMode: true }]) {
    await expect(resolveRemotePluginTaskRoute({ ...route, ...changed }, deps)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  }
  provider.remoteInvocationEnabled = false;
  await expect(resolveRemotePluginTaskRoute(route, deps)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  authorized = false;
  await expect(resolveRemotePluginTaskRoute(route, deps)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  deps.readProviders = async () => { throw Error('private endpoint and token'); };
  await expect(resolveRemotePluginTaskRoute(route, deps)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  await expect(resolveRemotePluginTaskRoute(route, deps)).rejects.not.toThrow('private endpoint');
  deps.readProviders = async () => { return []; };
  deps.assertCurrent.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new PluginTaskError('PERMISSION_DENIED', 'Owner changed'); });
  await expect(resolveRemotePluginTaskRoute(route, deps)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it.each(['other-computer', 'share:provider'])('admits remote plugin-engine (acp) routes on %s only against live offered engines', async agentDeviceId => {
  const route: PluginTaskRoute = {
    agentKind: 'acp',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    effort: 'high',
    fastMode: false,
    agentDeviceId,
  };
  let engine: PluginEngineView = {
    key: 'antigravity:agy',
    providerId: 'acp-plugin:antigravity:agy',
    ghostId: 'antigravity',
    harnessId: 'agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'high'] }],
    permissionModes: [],
    defaultPermissionMode: 'ask',
  };
  const deps = {
    assertCurrent: vi.fn(),
    readProviders: vi.fn(async () => []),
    readPluginEngines: vi.fn(async () => [engine]),
  };
  expect(await resolveRemotePluginTaskRoute(route, deps)).toEqual(route);
  expect(deps.readPluginEngines).toHaveBeenCalledWith(agentDeviceId, { forAdmission: true });
  expect(deps.readProviders).not.toHaveBeenCalled();
  for (const changed of [{ providerId: 'acp-plugin:other:x' }, { model: 'other' }, { effort: 'xhigh' }, { fastMode: true }]) {
    await expect(resolveRemotePluginTaskRoute({ ...route, ...changed }, deps)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
  }
  engine = { ...engine, suspended: true };
  await expect(resolveRemotePluginTaskRoute(route, deps)).rejects.toMatchObject({ code: 'ROUTE_UNAVAILABLE' });
});

it.each(['other-computer', 'share:provider'])('forwards %s from the production task creator into ordinary Session storage', async agentDeviceId => {
  const creatorSource = readFileSync(new URL('../../localDb/ipc/pluginWorkspaceSessions.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('creator.ts', creatorSource, ts.ScriptTarget.Latest, true);
  const declaration = tree.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'createPluginTaskSession')!;
  const openSession = vi.fn(async ({ body }: { body: object }) => ({ row: body }));
  const create = compile(`return (${declaration.getText(tree).replace(/^export\s+/, '')});`, {
    getCurrentDbClientSnapshot: () => 'owner', projectForNewTask: async () => ({ projectDir: null, workspaceKind: 'dialogue' }),
    openSession, normalizeWorkingDirForStorage: (value: string) => value, log: { info: vi.fn() },
  });
  await create({ ghostId: 'p', sessionId: 'task', title: 'Remote', agentKind: 'codex', providerId: 'same', model: 'model',
    agentDeviceId, permissionMode: 'ask' });
  expect(openSession).toHaveBeenCalledWith(expect.objectContaining({
    source: 'plugin', body: expect.objectContaining({ agentDeviceId, providerId: 'same', permissionMode: 'ask' }),
  }));
});
function compile(text: string, deps: Record<string, unknown>) {
  const defaultQuery = {
    from: () => defaultQuery,
    where: () => defaultQuery,
    limit: async () => [{ agentKind: 'codex', providerId: 'old', agentDeviceId: null }],
  };
  deps = {
    readProviderGroupBinding: () => null,
    providerGroupService: null,
    savedPluginTaskRemoteRoute,
    applyPluginTaskModelRoute,
    resolvePluginTaskReadRoute,
    readPluginTaskMessages,
    builtinAgentKindOrNull,
    agentSwitchPending: { get: () => undefined },
    snapshot: { client: { drizzle: { select: () => defaultQuery } } },
    sessions: {},
    eq: () => true,
    ...deps,
  };
  return new Function(...Object.keys(deps), ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText)(...Object.values(deps));
}
function handler(kind: string, next: string, deps: Record<string, unknown>) {
  const branch = source.slice(source.indexOf(`      case '${kind}':`), source.indexOf(`      case '${next}':`));
  return compile(`return async function(pluginId,request){switch(request.kind){${branch}}}`, deps);
}

function readSessionCallback(deps: Record<string, unknown>) {
  const start = source.indexOf('      readSession: async (taskId, imLane) =>');
  const end = source.indexOf('      scheduleAutoTitle:', start);
  if (start < 0 || end <= start) throw new Error('Plugin task readSession callback fixture could not find its implementation');
  const property = source.slice(start, end).trim().replace(/,$/, '');
  return compile(`return ({${property}}).readSession;`, deps);
}

it.each(['other-computer', 'share:provider'])('uses the %s catalog in the production runtime controller', async agentDeviceId => {
  const remote = vi.fn(async () => [{ id: 'remote-only', name: 'Remote', source: 'user', connected: true,
    agents: ['codex'], routing: { codex: {} }, models: { codex: [{ id: 'model', efforts: ['high'] }] } }]);
  const local = vi.fn(() => { throw Error('Local catalog must not be used'); });
  let pending: Record<string, unknown> | undefined;
  const stage = vi.fn<typeof sessionAgentSwitch.performSessionAgentSwitch>(async (_deps, selection) => {
    pending = { runtimeSource: 'agent', targetAgentKind: selection.targetAgentKind, model: selection.model,
      providerId: selection.providerId, effort: selection.effort, fastMode: selection.fastMode,
      targetAgentDeviceId: selection.agentDeviceId };
    return { switched: false, agentKind: 'codex', model: 'old', engineReady: false, deferred: true };
  });
  const ports = {
    agentSwitchPending: { revision: () => 0, get: () => pending },
    readSessionRuntimeProfiles: async () => ({ effective: { agentKind: 'codex', model: 'old', effort: null, fastMode: false } }),
    readUsableAgentDeviceProviders: remote, getDesktopProviderService: local, assertModelRouteUsable: local,
    agentSwitchDeps: {},
    keepSessionTaskChoice: async () => {},
  };
  const run = createSessionControlRuntimeWriter(ports as unknown as Parameters<typeof createSessionControlRuntimeWriter>[0]);
  const request = { targetSessionId: 'task', expectedGeneration: getSessionRuntimeControlSnapshot('task').generation,
    patch: { harness: 'codex' as const, agentDeviceId, model: 'model', providerId: 'remote-only', effort: 'high' as const, fastMode: false } };
  const switchRoute = vi.spyOn(sessionAgentSwitch, 'performSessionAgentSwitch').mockImplementation(stage);
  try {
    expect(await run(request)).toMatchObject({ ok: true, pendingMutation: { profile: { agentDeviceId, model: 'model' } } });
    expect(remote).toHaveBeenCalledWith(agentDeviceId, 'codex', 'model', 'remote-only');
    expect(stage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ agentDeviceId, providerId: 'remote-only' }));
    expect(local).not.toHaveBeenCalled();
    remote.mockResolvedValueOnce([]);
    expect(await run(request)).toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE' });
    expect(stage).toHaveBeenCalledTimes(1);
  } finally {
    switchRoute.mockRestore();
  }
});

it('reads remote output from its own task history and withholds it after plugin revocation', async () => {
  const epoch = {};
  let authorized = true;
  let revokeOnRead = false;
  const get = vi.fn(async () => {
    if (!authorized) throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
    return { resolvedConfig: { agentDeviceId: 'share:provider' } };
  });
  const read = vi.fn(async () => {
    if (revokeOnRead) authorized = false;
    return { items: [{ id: 'db-id', clientId: 'remote-output', role: 'assistant', content: 'Remote answer', createdAt: 100 }], nextCursor: null };
  });
  const run = handler('readMessages', 'getRun', { service: { get }, getCurrentDbClientSnapshot: () => epoch,
    drainPersistQueue: async () => {}, getMessagesForHistory: read, PluginTaskError });
  expect(await run('p', { kind: 'readMessages', taskId: 'own-remote-task' })).toEqual({
    items: [{ id: 'remote-output', role: 'assistant', content: 'Remote answer', createdAt: 100 }], nextCursor: null,
  });
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['own-remote-task'] }));
  revokeOnRead = true;
  await expect(run('p', { kind: 'readMessages', taskId: 'own-remote-task' })).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
});

it('ties the progress page to the authorized run and its own task', async () => {
  const epoch = {};
  const read = vi.fn(async () => ({ items: [], nextCursor: null }));
  const run = handler('readMessages', 'getRun', {
    service: { get: async () => ({}), getRun: async () => ({
      runId: 'r', taskId: 'chat-a', inputMessageId: 'plugin-task:r', acceptedAt: 123,
    }) },
    getCurrentDbClientSnapshot: () => epoch, getMessagesForHistory: read, drainPersistQueue: async () => {}, PluginTaskError,
  });
  await expect(run('p', { kind: 'readMessages', taskId: 'chat-b', progressForRun: 'r' }))
    .rejects.toMatchObject({ code: 'TASK_NOT_FOUND' });
  expect(read).not.toHaveBeenCalled();
  expect(await run('p', { kind: 'readMessages', taskId: 'chat-a', progressForRun: 'r' }))
    .toEqual({ progressForRun: 'r', items: [], nextCursor: null });
  expect(read).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['chat-a'],
    pluginProgressInputId: 'plugin-task:r', fromMs: 123 }));
});

it('binds a deferred plugin task switch to the remote ACP route using its default effort', async () => {
  const resolveStart = source.indexOf('    const resolveRoute = async');
  const resolveSource = source.slice(resolveStart, source.indexOf('    const readExecution', resolveStart));
  const applyStart = source.indexOf('      setModel: async (');
  const applySource = source.slice(applyStart, source.indexOf('      assertTeamPlanUnstarted:', applyStart)).trim().replace(/,$/, '');
  const groupId = 'route:test';
  const picked = { agentKind: 'acp' as const, providerId: 'acp-plugin:fixture:engine', model: 'new-model', agentDeviceId: 'remote' };
  const fallback: PluginTaskRoute = {
    agentKind: 'acp', providerId: picked.providerId, model: 'old-model', agentDeviceId: 'remote', effort: 'high',
    fastMode: false, modelGroup: groupId,
  };
  const engines: PluginEngineView[] = [{
    key: 'fixture:engine', providerId: picked.providerId, ghostId: 'fixture', harnessId: 'engine', name: 'Fixture',
    availability: { state: 'available' }, permissionModes: [], defaultPermissionMode: 'ask',
    models: [
      { id: 'old-model', displayName: 'Old', efforts: ['high'] },
      { id: 'new-model', displayName: 'New', efforts: ['low'] },
    ],
  }];
  const pending = sessionAgentSwitch.createPendingAgentSwitchRegistry();
  const bind = vi.fn(() => true);
  const prepare = vi.fn(async () => ({ route: picked, token: 'prepared' }));
  const api = compile(`${resolveSource}\nreturn { resolveRoute, setModel: ({${applySource}}).setModel };`, {
    assertPlugin: () => {}, assertCurrent: () => {}, getPluginTaskDefaults: () => fallback,
    modelGroupSessionStart: { prepare },
    PLUGIN_ENGINE_DEFAULT_MODEL: 'default', resolveRemotePluginTaskRoute, readRemotePluginEngines: async () => engines,
    readPluginRouteProviders: async () => [], pendingPluginGroupStarts: new Map(), pluginGroupKey: () => 'start',
    agentSwitchPending: pending, agentSwitchDeps: {},
    performSessionAgentSwitch: async (_deps: unknown, params: {
      sessionId: string;
      targetAgentKind: sessionAgentSwitch.PendingAgentSwitchIntent['targetAgentKind'];
      model: string;
      effort?: string | null;
      beforeMutation?: () => Promise<void>;
    }) => {
      await params.beforeMutation?.();
      pending.set(params.sessionId, {
        targetAgentKind: params.targetAgentKind, model: params.model, providerId: picked.providerId,
        targetAgentDeviceId: picked.agentDeviceId, ...(params.effort ? { effort: params.effort } : {}),
      });
      return { deferred: true };
    },
    bindModelGroupSession: bind, modelGroupCandidateKey,
  });
  const route = await api.resolveRoute('plugin', undefined, undefined, 'switch');
  await expect(api.setModel('task', route, async () => {})).resolves.toEqual({ status: 'deferred' });
  expect(route).toEqual({ ...picked, modelGroup: groupId, effort: '', fastMode: false });
  const pickedKey = modelGroupCandidateKey(picked);
  expect(bind).toHaveBeenCalledWith('task', { type: 'route', id: groupId }, pickedKey);
  expect(pending.get('task')).toMatchObject({ model: picked.model, modelGroupPickedKey: pickedKey });
  expect(pending.get('task')?.effort).toBeUndefined();
  const adapted = { ...picked, effort: 'low' };
  prepare.mockResolvedValueOnce({ route: adapted, token: 'adapted' });
  const requested = await api.resolveRoute('plugin', { ...fallback, routeTaskEffort: 'xhigh' }, undefined, 'switch');
  await expect(api.setModel('custom', requested, async () => {})).resolves.toEqual({ status: 'deferred' });
  expect(bind).toHaveBeenLastCalledWith('custom', { type: 'route', id: groupId }, pickedKey, expect.any(Number), {
    taskEffort: true, taskEffortLevel: 'xhigh',
  });
  expect(pending.get('custom')).toMatchObject({ model: picked.model, modelGroupPickedKey: pickedKey, effort: 'low' });
  expect(await api.resolveRoute('plugin')).toEqual({ ...picked, effort: '', fastMode: false });
  prepare.mockRejectedValueOnce(new Error('route unavailable'));
  const { modelGroup: _group, ...concreteFallback } = fallback;
  expect(await api.resolveRoute('plugin', fallback, undefined, 'switch')).toEqual(concreteFallback);
});

it('applies project permission only after the selected idle Agent has replaced the old one', async () => {
  const start = source.indexOf('      setModel: async (');
  const property = source.slice(start, source.indexOf('      assertTeamPlanUnstarted:', start)).trim().replace(/,$/, '');
  let effective = { agentKind: 'codex' as 'codex' | 'claude-code', model: 'old', providerId: 'old', effort: null, fastMode: false };
  let pending: typeof effective | null = null;
  let generation = 0;
  let permission = 'auto';
  const live = { agentKind: effective.agentKind, isTurnRunning: () => false, getTurnControlSnapshot: () => ({}),
    capabilities: { permissionModes: [{ id: 'ask' }, { id: 'auto' }], setPermissionModeMidSession: { supported: true } } };
  const writePermission = vi.fn(async ({ mode, beforeMutation }: { mode: string; beforeMutation?: () => Promise<void> }) => {
    await beforeMutation?.();
    if (!live.capabilities.permissionModes.some(item => item.id === mode)) throw Error('Old Agent cannot use this permission');
    permission = mode;
  });
  const control = createSessionControlService({
    sessionExists: async () => true, isPluginEngineTask: async () => false, getLiveSession: () => live,
    getSessionActivitySnapshot: async () => ({}),
    readQueueBlock: async () => undefined,
    getSessionRuntimeDetails: async () => ({ runtimeGeneration: generation, effectiveProfile: effective,
      baselineProfile: effective, pendingMutation: pending ? { profile: pending } : null, permissionMode: permission }),
    setSessionRuntime: async ({ patch, beforeMutation }: Parameters<SessionControlServiceDeps['setSessionRuntime']>[0]) => {
      await beforeMutation?.();
      pending = { ...effective, ...patch, agentKind: patch.harness ?? effective.agentKind } as typeof effective;
      return { ok: true, status: 'deferred', generation: ++generation, effectiveProfile: effective, pendingMutation: { profile: pending } };
    },
    setSessionPermissionMode: writePermission,
  } as unknown as SessionControlServiceDeps);
  const handoff = vi.fn(async () => {
    effective = pending!; pending = null;
    live.agentKind = 'claude-code'; live.capabilities.permissionModes = [{ id: 'ask' }, { id: 'acceptEdits' }];
  });
  const apply = compile(`return ({${property}}).setModel;`, {
    PluginTaskError, sessionControlService: control, agentSwitchDeps: {}, applyPendingAgentSwitchIfIdle: handoff,
  });
  await expect(apply('task', { agentKind: 'cc', providerId: 'claude', model: 'model', effort: '', fastMode: false },
    async () => {}, 'acceptEdits')).resolves.toEqual({ status: 'applied' });
  expect(handoff).toHaveBeenCalledOnce();
  expect(permission).toBe('acceptEdits');
  expect(writePermission).toHaveBeenCalledOnce();
});

it.each([
  {pending:'claude-code', target:'codex', harness:'codex'},
  {pending:undefined, target:'cc', harness:'claude-code'},
  {pending:undefined, target:'codex', harness:undefined},
])('routes an explicit model choice through the correct runtime controller: %j', async ({pending,target,harness}) => {
  const start = source.indexOf('      setModel: async (');
  const property = source.slice(start, source.indexOf('      assertTeamPlanUnstarted:',start)).trim().replace(/,$/, '');
  const set = vi.fn(async () => ({ok:true,status:'applied'}));
  const apply = compile(`return ({${property}}).setModel;`, {PluginTaskError,sessionControlService:{
    getSessionRuntime:async()=>({ok:true,runtime:{runtimeGeneration:7,effectiveProfile:{agentKind:'codex'},pendingMutation:pending ? {profile:{agentKind:pending}} : null}}),
    setSessionRuntime:set,
  }});
  const assertCurrent=vi.fn();
  await apply('task',{agentKind:target,providerId:'chosen',model:'chosen-model',effort:'medium',fastMode:false},assertCurrent);
  expect(assertCurrent).toHaveBeenCalledOnce();
  expect(set).toHaveBeenCalledWith({targetSessionId:'task',expectedGeneration:7,beforeMutation:assertCurrent,patch:{
    ...(harness ? {harness} : {}),providerId:'chosen',model:'chosen-model',effort:'medium',fastMode:false,
  }});
});

it.each([
  { current: undefined, target: 'other-computer' },
  { current: 'other-computer', target: 'share:provider' },
  { current: 'share:provider', target: undefined },
  { current: 'share:provider', target: 'share:provider' },
])('stages the complete source change $current → $target without touching the active turn', async ({ current, target }) => {
  const start = source.indexOf('      setModel: async (');
  const property = source.slice(start, source.indexOf('      assertTeamPlanUnstarted:', start)).trim().replace(/,$/, '');
  const set = vi.fn(async () => ({ ok: true, status: 'deferred' }));
  const apply = compile(`return ({${property}}).setModel;`, { PluginTaskError, sessionControlService: {
    getSessionRuntime: async () => ({ ok: true, runtime: { runtimeGeneration: 7,
      effectiveProfile: { agentKind: 'codex', agentDeviceId: current }, pendingMutation: null } }),
    setSessionRuntime: set,
  } });
  const guard = vi.fn();
  await apply('task', { agentKind: 'codex', providerId: 'same', model: 'model', effort: '', fastMode: false,
    ...(target ? { agentDeviceId: target } : {}) }, guard);
  expect(set).toHaveBeenCalledWith(expect.objectContaining({ beforeMutation: guard,
    patch: { harness: 'codex', providerId: 'same', model: 'model', effort: null, fastMode: false, agentDeviceId: target ?? null } }));
});

it.each(['other-computer', 'share:provider'])('keeps source %s in task configuration and revision across deferred relocation', async agentDeviceId => {
  const local = { agentKind: 'codex', providerId: 'provider', model: 'model', effort: 'high', fastMode: false };
  const remote = { ...local, agentDeviceId };
  const row = { id: 'task', source: 'plugin', status: 'active', permissionMode: 'ask', ...local };
  const query = { from: () => query, where: () => query, limit: async () => [row] };
  let profile = { effective: local, pendingMutation: null as { profile: typeof remote } | null };
  const read = readSessionCallback({
    assertCurrent: () => {}, snapshot: { client: { drizzle: { select: () => query } } },
    sessions: {}, eq: () => true, pluginTaskConfigHash: createHash, readSessionRuntimeProfiles: async () => profile,
  });
  const before = await read('task');
  profile.pendingMutation = { profile: remote };
  const pending = await read('task');
  expect(pending.resolvedConfig).toEqual(remote);
  expect(pending.revision).not.toBe(before.revision);
  profile = { effective: remote, pendingMutation: null };
  const applied = await read('task');
  expect(applied.resolvedConfig).toEqual(remote);
  expect(applied.revision).toBe(pending.revision);
});

it('keeps a verified remote provider group as the source while rejecting an unrelated executor', async () => {
  const configuration = { agentKind: 'codex', model: 'model', providerId: 'member-account', effort: 'high', fastMode: false, agentDeviceId: 'executor' };
  const row = { id: 'task', source: 'plugin', status: 'active', ...configuration };
  const query = { from: () => query, where: () => query, limit: async () => [row] };
  let group: { groupDeviceId: string; providerId: string } | null = { groupDeviceId: 'group-computer', providerId: 'group-account' };
  let pending = true;
  let unavailable = false;
  const read = readSessionCallback({
    assertCurrent: () => {}, snapshot: { client: { drizzle: { select: () => query } } },
    sessions: {}, eq: () => true, pluginTaskConfigHash: createHash,
    readSessionRuntimeProfiles: async () => ({ effective: configuration, pendingMutation: pending
      ? { profile: { ...configuration, providerId: group!.providerId, agentDeviceId: group!.groupDeviceId } } : null }),
    readProviderGroupBinding: () => ({}), providerGroupService: { sessionGroup: async () => {
      if (unavailable) throw Error('Group computer is offline');
      return group;
    } },
  });
  const staged = await read('task');
  pending = false;
  const bound = await read('task');
  expect(bound.resolvedConfig).toEqual({ ...configuration, agentDeviceId: 'group-computer', providerId: 'group-account' });
  expect(bound.revision).toBe(staged.revision);
  group = null;
  const unbound = await read('task');
  expect(unbound.resolvedConfig).toEqual(configuration);
  expect(unbound.revision).not.toBe(bound.revision);
  unavailable = true;
  expect((await read('task')).resolvedConfig).toEqual(configuration);
});

it.each(['codex', 'cc'])('rechecks preferences after runtime admission waits for %s', async agentKind => {
  const start = source.indexOf('      setModel: async (');
  const property = source.slice(start, source.indexOf('      assertTeamPlanUnstarted:', start)).trim().replace(/,$/, '');
  let selectedModel = 'selected';
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const admission = new Promise<void>(resolve => { release = resolve; });
  const write = vi.fn();
  const apply = compile(`return ({${property}}).setModel;`, { PluginTaskError, sessionControlService: {
    getSessionRuntime: async () => ({ ok: true, runtime: {
      runtimeGeneration: 7, effectiveProfile: { agentKind: 'codex' },
    } }),
    setSessionRuntime: async ({ beforeMutation, patch }: {
      beforeMutation?: () => Promise<void>; patch: { model: string };
    }) => {
      entered();
      await admission;
      await beforeMutation?.();
      write(patch.model);
      return { ok: true, status: 'applied' };
    },
  } });
  const assertCurrent = async () => {
    if (selectedModel !== 'selected') throw new PluginTaskError('STALE_REVISION', 'preferences changed');
  };
  const result = apply('task', {
    agentKind, model: 'selected', providerId: 'provider', effort: 'medium', fastMode: false,
  }, assertCurrent);
  const rejected = expect(result).rejects.toMatchObject({ code: 'STALE_REVISION' });
  await waiting;
  selectedModel = 'new-selection';
  release();
  await rejected;
  expect(write).not.toHaveBeenCalled();
});

it.each(['auto', 'acceptEdits'])('exposes independent Plan Mode alongside stored %s permission', async permissionMode => {
  const row = {id:'task',source:'plugin',agentKind:'codex',status:'active',permissionMode,planModeEnabled:true};
  const query = {from:()=>query,where:()=>query,limit:async()=>[row]};
  const read = readSessionCallback({assertCurrent:()=>{},snapshot:{client:{drizzle:{select:()=>query}}},sessions:{},eq:()=>true,pluginTaskConfigHash:createHash,readSessionRuntimeProfiles:async()=>null});
  const plan = await read('task');
  expect(plan).toMatchObject({permissionMode,planModeEnabled:true});
  row.planModeEnabled=false;
  const normal = await read('task');
  expect(normal).toMatchObject({permissionMode,planModeEnabled:false});
  expect(normal.revision).not.toBe(plan.revision);
});

it.each(['codex', 'claude-code'] as const)('keeps the accepted next-input route stable when a deferred %s switch settles', async agentKind => {
  const old = {agentKind:'codex',providerId:'old-provider',model:'old',effort:'medium',fastMode:false};
  const next = {agentKind,providerId:'selected-provider',model:'selected',effort:'high',fastMode:false};
  const row = {id:'task',source:'plugin',status:'active',permissionMode:'ask',planModeEnabled:false,...old};
  let pending = true;
  const query = {from:()=>query,where:()=>query,limit:async()=>[row]};
  const read = readSessionCallback({
    assertCurrent:()=>{}, snapshot:{client:{drizzle:{select:()=>query}}}, sessions:{},eq:()=>true,pluginTaskConfigHash:createHash,
    readSessionRuntimeProfiles:async()=>({effective:pending ? old : next,pendingMutation:pending ? {profile:next} : null}),
  });
  const accepted = await read('task');
  expect(accepted.resolvedConfig).toEqual({...next,agentKind:agentKind==='claude-code'?'cc':agentKind});
  pending=false;
  Object.assign(row,next,{agentKind:agentKind==='claude-code'?'cc':agentKind});
  const applied = await read('task');
  expect(applied.resolvedConfig).toEqual(accepted.resolvedConfig);
  expect(applied.revision).toBe(accepted.revision);
});

it('keeps the accepted next-input route and revision stable when a deferred switch crosses an acp boundary', async () => {
  const old = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', effort: 'medium', fastMode: false, agentDeviceId: null as string | null };
  const next = { agentKind: 'acp' as const, providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-pro', effort: 'high', fastMode: false, agentDeviceId: 'mac-mini' };
  const row = { id: 'task', source: 'plugin', status: 'active', permissionMode: 'ask', planModeEnabled: false, ...old };
  let pending: Record<string, unknown> | undefined = {
    targetAgentKind: 'acp',
    providerId: next.providerId,
    model: next.model,
    effort: next.effort,
    fastMode: false,
    targetAgentDeviceId: next.agentDeviceId,
    runtimeSource: 'agent',
  };
  const query = { from: () => query, where: () => query, limit: async () => [row] };
  const read = readSessionCallback({
    assertCurrent: () => {},
    snapshot: { client: { drizzle: { select: () => query } } },
    sessions: {},
    eq: () => true,
    pluginTaskConfigHash: createHash,
    agentSwitchPending: { get: () => pending },
    readSessionRuntimeProfiles: async () => (row.agentKind === 'acp' ? null : { effective: old, pendingMutation: null }),
  });
  const beforeSend = await read('task');
  expect(beforeSend.resolvedConfig).toEqual(next);
  pending = undefined;
  Object.assign(row, next);
  const afterSend = await read('task');
  expect(afterSend.resolvedConfig).toEqual(beforeSend.resolvedConfig);
  expect(afterSend.revision).toBe(beforeSend.revision);
});

it('freezes the directory returned by admission without mutating the caller plan', async () => {
  const epoch = {};
  const save = vi.fn();
  const plan = { concurrency: 1, items: [{ label: 'sample', workingDir: '/root/link', route: {} }] };
  const run = handler('setTeamPlan', 'releaseWorker', {
    PluginTaskError, withSendToSessionLock: async (_: string, fn: () => unknown) => fn(),
    getCurrentDbClientSnapshot: () => epoch,
    service: { get: async () => ({ revision: 1, workingDir: '/root' }), setTeamPlan: save },
    getPluginTaskDefaults: () => ({ workingDir: '/root' }), isPluginTaskAuthorized: () => true,
    isGhostPickedDir: () => false, resolvePluginWorkerDirectory: async () => '/root/original',
  });
  await run('plugin', { kind: 'setTeamPlan', taskId: 'task', plan });
  expect(save).toHaveBeenCalledWith('plugin', 'task', {
    ...plan, items: [{ ...plan.items[0], workingDir: '/root/original' }],
  });
  expect(plan.items[0].workingDir).toBe('/root/link');
});

it('retargeting a real symlink cannot change the stored plan directory', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'plugin-plan-target-')));
  try {
    const original = path.join(root, 'original'), other = path.join(root, 'other'), link = path.join(root, 'link');
    await mkdir(original); await mkdir(other); await symlink(original, link, 'junction');
    const epoch = {}, save = vi.fn();
    const plan = { concurrency: 1, items: [{ label: 'sample', workingDir: link, route: {} }] };
    const run = handler('setTeamPlan', 'releaseWorker', {
      PluginTaskError, withSendToSessionLock: async (_: string, fn: () => unknown) => fn(),
      getCurrentDbClientSnapshot: () => epoch,
      service: { get: async () => ({ revision: 1, workingDir: root }), setTeamPlan: save },
      getPluginTaskDefaults: () => ({ workingDir: root }), isPluginTaskAuthorized: () => true,
      isGhostPickedDir: () => false, resolvePluginWorkerDirectory,
    });
    await run('plugin', { kind: 'setTeamPlan', taskId: 'task', plan });
    const stored = save.mock.calls[0][2].items[0].workingDir;
    await unlink(link); await symlink(other, link, 'junction');
    const resolve = (requested: string) => resolvePluginWorkerDirectory({ requested, leadDirectory: root, isPickedDirectory: () => false, assertCurrent: () => {} });
    expect(await resolve(stored)).toBe(original);
    expect(await resolve(link)).toBe(other);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['provider', 'receipt', 'directory', 'creator'])('keeps default-route configuration current through %s awaits', async phase => {
  const resolveStart = source.indexOf('    const resolveRoute = async');
  const resolveSource = source.slice(resolveStart, source.indexOf('    const readExecution', resolveStart));
  const createStart = source.indexOf('      createSession: async');
  const createSource = source.slice(createStart, source.indexOf('      readSession:', createStart)).trim().replace(/,$/, '');
  for (const field of ['agentKind', 'model', 'providerId', 'effort', 'fastMode'] as const) {
    const epoch = {};
    const initial: PluginTaskRoute = { agentKind: 'codex', model: 'model', providerId: 'one', effort: 'high', fastMode: false };
    const cfg = { ...initial, workingDir: '/root', permissionMode: 'plan' };
    const change = () => {
      if (field === 'agentKind') cfg.agentKind = 'pi';
      if (field === 'model') cfg.model = 'other';
      if (field === 'providerId') cfg.providerId = 'two';
      if (field === 'effort') cfg.effort = 'low';
      if (field === 'fastMode') cfg.fastMode = true;
    };
    let lookups = 0;
    const create = vi.fn(async ({ shouldContinue }: { shouldContinue: () => boolean }) => {
      if (phase === 'creator') change();
      if (!shouldContinue()) throw new PluginTaskError('PERMISSION_DENIED', 'changed');
    });
    const api = compile(`${resolveSource}\nreturn {resolveRoute, create: ({${createSource}}).createSession};`, {
      PluginTaskError, snapshot: epoch, assertPlugin: vi.fn(),
      getPluginTaskDefaults: () => ({ ...cfg }), getPluginTaskSourceSessionId: () => undefined,
      resolveSessionExecution: createSessionExecutionResolver({
        captureOwner: () => () => {}, readCaller: async () => { throw Error('unexpected caller'); }, readDefault: () => undefined,
        availableAgents: () => ['claude-code', 'codex', 'pi'],
        availableModels: () => ['model', 'other'].map(id => ({ id, efforts: ['high', 'low'], supportsFastMode: true })),
        hasCindyAiApiKey: () => true,
        readProviderRouting: async () => {
          if (++lookups === 1 && phase === 'provider') change();
          const providers = ['one','two'].map(id => ({ id, name: id, models: ['model','other'] }));
          return { availability: { 'claude-code': providers, codex: providers, pi: providers }, resolveDefaultProviderIdForModel: () => 'one' };
        },
      }),
      routeUnavailable: () => { throw Error('unavailable'); },
      pluginTaskSelectionIsOpen, pluginTaskRouteAttempts, savedPluginTaskRemoteRoute,
      readRemotePluginEngines: async () => [],
      admitLocalPluginEngineTaskRoute: (sel: Record<string, unknown>) => ({
        agentKind: 'acp' as const,
        providerId: String(sel.providerId ?? ''),
        model: String(sel.model ?? ''),
        effort: typeof sel.effort === 'string' ? sel.effort : '',
        fastMode: false as const,
      }),
      isPluginEngineKind: (kind: unknown) => kind === 'acp',
      maker: { getSessionMeta: async () => null },
      getEffectiveAuxiliaryModelRefs: () => [], getEffectiveAuxiliaryModelChainSnapshot: () => '',
      auxiliaryChainSessionCandidates: () => [],
      resolvePluginWorkerDirectory: async () => { if (phase === 'directory') change(); return '/root'; },
      createPluginTaskSession: create, clampPluginTaskPermissionMode: (value: string) => value,
      getCurrentDbClientSnapshot: () => epoch, isPluginTaskAuthorized: () => true,
      notifyGhostSessionEvent: vi.fn(), broadcastSessionCreated: vi.fn(),
    });
    const route = await api.resolveRoute('plugin');
    if (phase === 'receipt') change();
    await expect(api.create('plugin', 'task', 'title', route, false)).rejects.toThrow();
    if (phase !== 'creator') expect(create).not.toHaveBeenCalled();
  }
});

const loadTaskDefaults = createGhostProductionCallbacks<{
  getPluginTaskDefaults(id: string): Record<string, unknown>;
}>({ functions: ['getPluginTaskDefaults'] });
it.each([undefined, 'auto'] as const)('creates independently of hidden defaults with permission %s', async permissionMode => {
  const start = source.indexOf('      createSession: async');
  const property = source.slice(start, source.indexOf('      readSession:', start)).trim().replace(/,$/, '');
  const epoch = {};
  const stored = { model: 'old', permissionMode: 'bypassPermissions', workingDir: '/old' };
  const read = vi.fn(() => stored);
  const defaults = loadTaskDefaults({ readPluginTaskConfig: read,
    findGhostForInstanceId: () => ({ manifest: { showTaskPreferences: false } }) });
  const route: PluginTaskRoute = { agentKind: 'codex', providerId: 'mine', model: 'current', effort: 'high', fastMode: false };
  let approved = true;
  const create = vi.fn(async ({ shouldContinue }: { shouldContinue(): boolean }) => {
    stored.model = 'changed'; stored.permissionMode = 'ask'; stored.workingDir = '/changed';
    expect(shouldContinue()).toBe(true);
    approved = false;
    expect(shouldContinue()).toBe(false);
  });
  const directory = vi.fn();
  const run = compile(`return ({${property}}).createSession;`, {
    ...defaults, PluginTaskError, snapshot: epoch, assertPlugin: vi.fn(),
    resolveRoute: async () => route, resolvePluginWorkerDirectory: directory,
    createPluginTaskSession: create, clampPluginTaskPermissionMode,
    getCurrentDbClientSnapshot: () => epoch, isPluginTaskAuthorized: () => approved,
    notifyGhostSessionEvent: vi.fn(), broadcastSessionCreated: vi.fn(),
  });
  await run('plugin', 'task', 'title', route, false, undefined, undefined, undefined, false, undefined, permissionMode);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ ...route, permissionMode: permissionMode ?? 'ask' }));
  expect(create.mock.calls[0]![0]).not.toHaveProperty('workingDir');
  expect(directory).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it('forwards the explicit route when revalidating creation', async () => {
  const start = source.indexOf('      createSession: async');
  const property = source.slice(start, source.indexOf('      readSession:', start)).trim().replace(/,$/, '');
  const epoch = {};
  const route: PluginTaskRoute = { agentKind: 'codex', providerId: 'mine', model: 'explicit', effort: 'high', fastMode: false };
  const resolveRoute = vi.fn(async () => route);
  const create = vi.fn();
  const run = compile(`return ({${property}}).createSession;`, {
    PluginTaskError, snapshot: epoch, assertPlugin: vi.fn(),
    getPluginTaskDefaults: () => ({ model: 'different-default', permissionMode: 'plan' }),
    resolveRoute, createPluginTaskSession: create, clampPluginTaskPermissionMode: (x: string) => x,
    getCurrentDbClientSnapshot: () => epoch, isPluginTaskAuthorized: () => true,
    notifyGhostSessionEvent: vi.fn(), broadcastSessionCreated: vi.fn(),
  });
  await run('plugin', 'task', 'title', route, true, route);
  expect(resolveRoute).toHaveBeenCalledWith('plugin', route, undefined);
  expect(create).toHaveBeenCalledOnce();
});

it.each(['pending', 'empty', 'incomplete', 'error'])('restores Lead input before reporting team state: %s', async state => {
  let restored = false;
  let pending: string[] = [];
  const query = { from: () => query, where: () => query, limit: async () => [], groupBy: async () => [] };
  const epoch = { client: { drizzle: { select: () => query } } } as unknown as CurrentDbClientSnapshot;
  const workspace = vi.fn(async () => ({ ok: true as const, workers: [] }));
  const result = getPluginTaskTeam('plugin', 'task', {
    getCurrentDbClientSnapshot: () => epoch,
    getTask: async (_pluginId, taskId) => ({ taskId }),
    readWorkspace: workspace,
    readWorkerCompletion: async () => { throw Error('No workers'); },
    getSession: () => undefined,
    readCapacity: (occupiedSlots) => ({ hardLimit: 4, occupiedSlots, remainingSlots: 4 - occupiedSlots }),
    inputQueue: {
      ensureQueueRestored: async () => {
        if (state === 'error') throw Error('queue unavailable');
        restored = state !== 'incomplete'; pending = state === 'pending' ? ['old input'] : [];
      },
      isQueueRestored: () => restored,
      getQueueControlSnapshot: () => ({ pendingQueue: pending }),
    },
  });
  if (state === 'incomplete' || state === 'error') await expect(result).rejects.toThrow();
  else expect((await result).leadWorking).toBe(state === 'pending');
});

it('getTeam batches daily_session_usage and message costs for lifetime totals after clearing context', async () => {
  const msgQuery = { from: () => msgQuery, where: () => msgQuery, orderBy: () => msgQuery, limit: async () => [{ at: 1000 }] };
  const leadQuery = { from: () => leadQuery, where: () => leadQuery, limit: async () => [{ totalTokenUsage: 0, totalCostCurrency: null, totalCostAmount: 0, totalCostIsApproximate: false, clearedAt: 1600 }] };
  const groupBy = vi.fn(async () => [
    { sessionId: 'lead-task', tokens: 2653171 },
    { sessionId: 'worker-acp-sess', tokens: 11126624 },
  ]);
  const dailyQuery = { from: () => dailyQuery, where: () => dailyQuery, groupBy };
  const usageMsgRows = vi.fn(async () => [
    {
      sessionId: 'lead-task',
      role: 'assistant',
      createdAt: 1500,
      agentMeta: JSON.stringify({
        turnCost: { amount: 0.042, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: { inputTokens: 2000, outputTokens: 1000, cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: 3000, model: 'gpt-6-luna' },
      }),
    },
    {
      sessionId: 'worker-acp-sess',
      role: 'assistant',
      createdAt: Date.parse('2026-11-21T00:00:00Z'),
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          inputTokens: 100_000,
          outputTokens: 50_000,
          cacheReadTokens: 1_000_000,
          cacheCreateTokens: 0,
          totalTokens: 1_150_000,
          model: 'gemini-4-neon',
        },
      }),
    },
  ]);
  const usageMsgQuery = { from: () => usageMsgQuery, where: usageMsgRows };
  const select = vi.fn()
    .mockReturnValueOnce(dailyQuery)
    .mockReturnValueOnce(usageMsgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(leadQuery);
  const epoch = { client: { drizzle: { select } } } as unknown as CurrentDbClientSnapshot;
  const result = await getPluginTaskTeam('plugin', 'lead-task', {
    readWorkerCompletion: async () => ({
      row: {
        createdAt: 900,
        activeTurnStartedAt: 1000,
        lastTurnEndedAt: 2000,
        totalTokenUsage: 0,
        totalCostCurrency: null,
        totalCostAmount: 0,
        totalCostIsApproximate: false,
        clearedAt: Date.parse('2026-11-22T00:00:00Z'),
        permissionMode: 'bypassPermissions',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        fastMode: false,
      },
      completedAt: 2000,
      status: 'done',
    }),
    getCurrentDbClientSnapshot: () => epoch,
    getTask: async (_pluginId, taskId) => ({ taskId }),
    readWorkspace: async () => ({
      ok: true,
      workers: [{ worker_id: 'w1', session_id: 'worker-acp-sess', status: 'done', label: 'eval-1' }],
    }),
    getSession: () => undefined,
    readCapacity: (occupiedSlots) => ({ hardLimit: 8, occupiedSlots, remainingSlots: 8 - occupiedSlots }),
    inputQueue: {
      ensureQueueRestored: async () => undefined,
      isQueueRestored: () => true,
      getQueueControlSnapshot: () => ({ pendingQueue: [] }),
    },
  });
  expect(groupBy).toHaveBeenCalledOnce();
  expect(usageMsgRows).toHaveBeenCalledOnce();
  expect(result.coordinatorUsage.tokens).toBe(2653171);
  expect(result.coordinatorUsage.costUSD).toBeCloseTo(0.042, 6);
  expect(result.coordinatorUsage.costBasis).toBe('reference');
  expect(result.workers[0].usage.tokens).toBe(11126624);
  expect(result.workers[0].usage.costUSD).toBeCloseTo(1.2, 6);
  expect(result.workers[0].usage.approximate).toBe(true);
  expect(result.workers[0].usage.costBasis).toBe('reference');
  expect(result.workers[0].usage.reason).toBeNull();
});

it('getTeam ties single-turn banded worker fallback to session route and custom budget state', async () => {
  const at = Date.parse('2026-12-12T13:20:00Z');
  const turnMeta = JSON.stringify({
    nativeForkAnchor: { agentKind: 'codex' },
    turnUsageDetails: {
      providerId: 'openai',
      billingSource: 'unknown',
      model: 'gpt-6.3-astra',
      inputTokens: 35_332,
      outputTokens: 6_016,
      cacheReadTokens: 396_160,
      cacheCreateTokens: 0,
      totalTokens: 437_508,
      firstUserRound: true,
    },
  });
  const msgQuery = { from: () => msgQuery, where: () => msgQuery, orderBy: () => msgQuery, limit: async () => [{ at: at - 1000 }] };
  const leadQuery = {
    from: () => leadQuery,
    where: () => leadQuery,
    limit: async () => [{
      totalTokenUsage: 0,
      totalCostCurrency: null,
      totalCostAmount: 0,
      totalCostIsApproximate: false,
      contextWindow: 258_400,
      contextWindowRuntime: 258_400,
      contextTokens: 38_926,
      clearedAt: null,
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      agentKind: 'codex',
      parentSessionId: null,
      forkedAtMessageId: null,
      pendingModelChoice: null,
    }],
  };
  const dailyQuery = { from: () => dailyQuery, where: () => dailyQuery, groupBy: async () => [] };
  const usageMsgQuery = {
    from: () => usageMsgQuery,
    where: async () => [
      { sessionId: 'worker-ok', role: 'assistant', createdAt: at, agentKind: 'codex', rewindAt: null, agentMeta: turnMeta },
      { sessionId: 'worker-switched', role: 'assistant', createdAt: at, agentKind: 'codex', rewindAt: null, agentMeta: turnMeta },
      { sessionId: 'worker-budget', role: 'assistant', createdAt: at, agentKind: 'codex', rewindAt: null, agentMeta: turnMeta },
      { sessionId: 'worker-budget-error', role: 'assistant', createdAt: at, agentKind: 'codex', rewindAt: null, agentMeta: turnMeta },
    ],
  };
  const select = vi.fn()
    .mockReturnValueOnce(dailyQuery)
    .mockReturnValueOnce(usageMsgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(leadQuery);
  const epoch = { client: { drizzle: { select } } } as unknown as CurrentDbClientSnapshot;
  const baseRow = {
    createdAt: at - 2000,
    activeTurnStartedAt: at - 1000,
    lastTurnEndedAt: at,
    totalTokenUsage: 437_508,
    totalCostCurrency: null,
    totalCostAmount: 0,
    totalCostIsApproximate: false,
    clearedAt: null,
    permissionMode: 'bypassPermissions' as const,
    providerId: 'openai',
    fastMode: false,
    contextWindow: 258_400,
    contextWindowRuntime: 258_400,
    contextTokens: 38_926,
    model: 'gpt-6.3-astra',
    agentKind: 'codex',
    parentSessionId: null,
    forkedAtMessageId: null,
    pendingModelChoice: null,
  };
  const result = await getPluginTaskTeam('plugin', 'lead-task', {
    readWorkerCompletion: async (_ep, sessionId) => ({
      row: sessionId === 'worker-switched'
        ? { ...baseRow, model: 'claude-sonnet-4-6', contextWindow: 200_000, contextWindowRuntime: 200_000 }
        : baseRow,
      completedAt: at,
      status: 'done',
    }),
    hasCustomContextWindowBudget: (sessionId) => {
      if (sessionId === 'worker-budget-error') throw new Error('unreadable');
      return sessionId === 'worker-budget';
    },
    getCurrentDbClientSnapshot: () => epoch,
    getTask: async (_pluginId, taskId) => ({ taskId }),
    readWorkspace: async () => ({
      ok: true,
      workers: [
        { worker_id: 'w1', session_id: 'worker-ok', status: 'done', label: 'ok' },
        { worker_id: 'w2', session_id: 'worker-switched', status: 'done', label: 'switched' },
        { worker_id: 'w3', session_id: 'worker-budget', status: 'done', label: 'budget' },
        { worker_id: 'w4', session_id: 'worker-budget-error', status: 'done', label: 'budget-error' },
      ],
    }),
    getSession: () => undefined,
    readCapacity: (occupiedSlots) => ({ hardLimit: 8, occupiedSlots, remainingSlots: 8 - occupiedSlots }),
    inputQueue: {
      ensureQueueRestored: async () => undefined,
      isQueueRestored: () => true,
      getQueueControlSnapshot: () => ({ pendingQueue: [] }),
    },
  });
  expect(result.workers[0].usage).toMatchObject({ costUSD: 0.68176, approximate: true, costBasis: 'reference', reason: null });
  expect(result.workers[1].usage).toMatchObject({ costUSD: null, costBasis: 'unknown' });
  expect(result.workers[2].usage).toMatchObject({ costUSD: null, costBasis: 'unknown' });
  expect(result.workers[3].usage).toMatchObject({ costUSD: null, costBasis: 'unknown' });
});

it('getTeam includes archived workers for historical cost backfill without counting them in active capacity or exposing deleted sessions', async () => {
  const at = Date.parse('2026-12-12T13:20:00Z');
  const astraMeta = JSON.stringify({
    nativeForkAnchor: { agentKind: 'codex' },
    turnUsageDetails: {
      providerId: 'openai',
      billingSource: 'unknown',
      model: 'gpt-6.3-astra',
      inputTokens: 35_332,
      outputTokens: 6_016,
      cacheReadTokens: 396_160,
      cacheCreateTokens: 0,
      totalTokens: 437_508,
      firstUserRound: true,
    },
  });
  const msgQuery = { from: () => msgQuery, where: () => msgQuery, orderBy: () => msgQuery, limit: async () => [{ at: at - 1000 }] };
  const leadQuery = { from: () => leadQuery, where: () => leadQuery, limit: async () => [{ totalTokenUsage: 0, totalCostCurrency: null, totalCostAmount: 0, totalCostIsApproximate: false, clearedAt: null }] };
  const reservationsQuery = { from: () => reservationsQuery, where: async () => [{ id: 'res-1' }] };
  const dailyQuery = { from: () => dailyQuery, where: () => dailyQuery, groupBy: async () => [] };
  const usageMsgQuery = {
    from: () => usageMsgQuery,
    where: async () => [
      { sessionId: 'worker-archived', role: 'assistant', createdAt: at, agentKind: 'codex', rewindAt: null, agentMeta: astraMeta },
      { sessionId: 'worker-active', role: 'assistant', createdAt: at, agentKind: 'codex', rewindAt: null, agentMeta: astraMeta },
    ],
  };
  const select = vi.fn()
    .mockReturnValueOnce(dailyQuery)
    .mockReturnValueOnce(usageMsgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(msgQuery)
    .mockReturnValueOnce(leadQuery)
    .mockReturnValueOnce(reservationsQuery);
  const epoch = { client: { drizzle: { select } } } as unknown as CurrentDbClientSnapshot;
  const baseRow = {
    createdAt: at - 2000,
    activeTurnStartedAt: at - 1000,
    lastTurnEndedAt: at,
    totalTokenUsage: 437_508,
    totalCostCurrency: null,
    totalCostAmount: 0,
    totalCostIsApproximate: false,
    clearedAt: null,
    permissionMode: 'bypassPermissions' as const,
    providerId: 'openai',
    fastMode: false,
    contextWindow: 258_400,
    contextWindowRuntime: 258_400,
    contextTokens: 38_926,
    model: 'gpt-6.3-astra',
    agentKind: 'codex',
    parentSessionId: null,
    forkedAtMessageId: null,
    pendingModelChoice: null,
  };
  const getSession = vi.fn(() => ({
    isTurnRunning: () => false,
    getTurnControlSnapshot: () => ({ pendingInteractionCount: 1 }),
  }));
  const result = await getPluginTaskTeam('plugin', 'lead-task', {
    readWorkerCompletion: async (_ep, sessionId) => ({
      row: {
        ...baseRow,
        status: sessionId === 'worker-archived' ? 'archived' : sessionId === 'worker-deleted' ? 'deleted' : 'active',
      },
      completedAt: at,
      status: 'done',
    }),
    getCurrentDbClientSnapshot: () => epoch,
    getTask: async (_pluginId, taskId) => ({ taskId }),
    readWorkspace: async () => ({
      ok: true,
      workflow: { workflow_id: 'team-1', status: 'active' },
      worker_count: 1,
      workers: [
        { worker_id: 'w1', session_id: 'worker-archived', status: 'done', archived: true, label: 'eval-archived' },
        { worker_id: 'w2', session_id: 'worker-active', status: 'done', label: 'eval-active' },
        { worker_id: 'w3', session_id: 'worker-deleted', status: 'done', archived: true, label: 'eval-deleted' },
      ],
    }),
    getSession,
    readCapacity: (occupiedSlots) => ({ hardLimit: 8, occupiedSlots, remainingSlots: 8 - occupiedSlots }),
    inputQueue: {
      ensureQueueRestored: async () => undefined,
      isQueueRestored: () => true,
      getQueueControlSnapshot: () => ({ pendingQueue: [] }),
    },
  });
  expect(result.workers).toHaveLength(2);
  expect(result.workers[0]).toMatchObject({
    worker_id: 'w1',
    archived: true,
    waitingForUser: false,
    usage: { costUSD: 0.68176, approximate: true, costBasis: 'reference', reason: null },
  });
  expect(result.workers[1]).toMatchObject({
    worker_id: 'w2',
    waitingForUser: true,
  });
  expect(result.workers[1]?.archived).toBeUndefined();
  expect(result.capacity).toMatchObject({ occupiedSlots: 2, remainingSlots: 6, advisory: true });
  expect(result.worker_count).toBe(1);
});

it('getOrcaWorkspaceInfoReadOnly skips live flow probes for archived workers and falls back to ended teams when includeArchived is true', async () => {
  const getWorkerFlowStatus = vi.fn(async () => ({ isWorking: false, willQueue: false, queuedCount: 0, queuePaused: false }));
  const getSessionStatus = vi.fn(() => 'idle');
  const readSessionActivity = vi.fn(async () => null);
  const readLatestTeam = vi.fn(async () => ({ id: 'team-ended', leadSessionId: 'lead-1', status: 'completed' }));
  const listWorkersByTeamIncludingArchived = vi.fn(async () => [
    {
      id: 'w-arch',
      sessionId: 'sess-arch',
      status: 'done',
      label: 'eval-1',
      role: 'worker',
      focused: false,
      idleSince: null,
      updatedAt: '2026-12-12T13:20:00Z',
      archived: true,
      session: { agentKind: 'codex' as const, model: 'gpt-6.3-astra', effort: 'high', workingDir: '/tmp/eval' },
    },
  ]);
  const deps = {
    readActiveTeam: async () => null,
    readLatestTeam,
    listWorkersByLead: async () => [],
    listWorkersByTeamIncludingArchived,
    getSessionStatus,
    readSessionActivity,
    getWorkerFlowStatus,
    readLatestAssistantMessage: async () => '',
  };

  const withoutArchived = await getOrcaWorkspaceInfoReadOnly(deps, 'lead-1');
  expect(withoutArchived.workflow).toBeNull();
  expect(withoutArchived.workers).toEqual([]);
  expect(readLatestTeam).not.toHaveBeenCalled();

  const withArchived = await getOrcaWorkspaceInfoReadOnly(deps, 'lead-1', undefined, undefined, { includeArchived: true });
  expect(withArchived.workflow).toEqual({ workflow_id: 'team-ended', lead_session_id: 'lead-1', status: 'completed' });
  expect(withArchived.worker_count).toBe(0);
  expect(withArchived.workers).toHaveLength(1);
  expect(withArchived.workers[0]).toMatchObject({
    worker_id: 'w-arch',
    archived: true,
    session_status: 'archived',
    is_working: false,
    queued_count: 0,
  });
  expect(getWorkerFlowStatus).not.toHaveBeenCalled();
  expect(getSessionStatus).not.toHaveBeenCalled();
  expect(readSessionActivity).not.toHaveBeenCalled();
});

it('getTeam handler forwards includeArchived to readWorkspace', async () => {
  const getPluginTaskTeamSpy = vi.fn(async (_pluginId: string, taskId: string, deps: { readWorkspace: (id: string) => unknown }) => {
    await deps.readWorkspace(taskId);
    return { ok: true };
  });
  const getOrcaWorkspaceInfoReadOnlySpy = vi.fn(async () => ({ ok: true, workers: [] }));
  const run = handler('getTeam', 'models', {
    getPluginTaskTeam: getPluginTaskTeamSpy,
    getCurrentDbClientSnapshot: () => ({}),
    service: { get: vi.fn() },
    inputCoordinator: {},
    getOrcaWorkspaceInfoReadOnly: getOrcaWorkspaceInfoReadOnlySpy,
    createOrcaDiagnosticsDeps: () => ({ tag: 'deps' }),
    readPluginWorkerCompletion: vi.fn(),
    maker: { getSession: vi.fn() },
    workerCapacitySnapshot: vi.fn(),
    readCollaborationSettings: vi.fn(),
    getGatewayModelPricingForModel: vi.fn(async () => null),
    getGatewayModelPricing: vi.fn(async () => null),
    isSessionContextWindowBudgetCustomized: vi.fn(() => false),
  });
  await run('plugin', { kind: 'getTeam', taskId: 'lead-1', includeArchived: true });
  expect(getOrcaWorkspaceInfoReadOnlySpy).toHaveBeenLastCalledWith({ tag: 'deps' }, 'lead-1', undefined, undefined, { includeArchived: true });
  await run('plugin', { kind: 'getTeam', taskId: 'lead-1' });
  expect(getOrcaWorkspaceInfoReadOnlySpy).toHaveBeenLastCalledWith({ tag: 'deps' }, 'lead-1', undefined, undefined, { includeArchived: false });
});

function createPluginTaskOpenFixture() {
  return {
    getCurrentDbClientSnapshot: vi.fn<() => CurrentDbClientSnapshot | null>().mockReturnValue(null),
    getTask: vi.fn(async () => ({ taskId: 'owned-task' })),
    assertCallerCurrent: vi.fn(),
    presentMobileTask: vi.fn(() => true),
    hasDesktopWindow: vi.fn(() => true),
    openDesktopTask: vi.fn(),
  };
}

it.each([undefined, 'mobile-page'])('opens an owned task only on its requested surface: %s', async mobilePageId => {
  const deps = createPluginTaskOpenFixture();
  const pending = openPluginTask('plugin', { taskId: 'requested-task', mobilePageId }, deps);
  expect(deps.getTask).toHaveBeenCalledWith('plugin', 'requested-task');
  expect(deps.assertCallerCurrent).not.toHaveBeenCalled();
  await expect(pending).resolves.toEqual({ opened: true, taskId: 'owned-task' });
  expect(deps.assertCallerCurrent).toHaveBeenCalledOnce();
  if (mobilePageId) {
    expect(deps.presentMobileTask).toHaveBeenCalledWith('plugin', mobilePageId, 'owned-task');
    expect(deps.openDesktopTask).not.toHaveBeenCalled();
  } else {
    expect(deps.presentMobileTask).not.toHaveBeenCalled();
    expect(deps.openDesktopTask).toHaveBeenCalledWith('owned-task');
  }
});

it.each(['task ownership', 'caller authorization', 'account epoch'])('does not navigate after losing %s', async reason => {
  const deps = createPluginTaskOpenFixture();
  const denied = new PluginTaskError('PERMISSION_DENIED', reason);
  if (reason === 'task ownership') deps.getTask.mockRejectedValueOnce(denied);
  if (reason === 'caller authorization') deps.assertCallerCurrent.mockImplementationOnce(() => { throw denied; });
  if (reason === 'account epoch') deps.getCurrentDbClientSnapshot.mockReturnValueOnce({ clientEpoch: 1 } as CurrentDbClientSnapshot);
  await expect(openPluginTask('plugin', { taskId: 'task', mobilePageId: 'mobile-page' }, deps))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(deps.presentMobileTask).not.toHaveBeenCalled();
  expect(deps.openDesktopTask).not.toHaveBeenCalled();
});

it.each([undefined, 'mobile-page'])('does not fall back to a different surface when %s is unavailable', async mobilePageId => {
  const deps = createPluginTaskOpenFixture();
  if (mobilePageId) deps.presentMobileTask.mockReturnValue(false);
  else deps.hasDesktopWindow.mockReturnValue(false);
  await expect(openPluginTask('plugin', { taskId: 'task', mobilePageId }, deps))
    .rejects.toMatchObject({ code: 'HOST_NOT_READY', retryable: true });
  expect(deps.openDesktopTask).not.toHaveBeenCalled();
  if (!mobilePageId) expect(deps.presentMobileTask).not.toHaveBeenCalled();
});
