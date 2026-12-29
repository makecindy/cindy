import { BUNDLED_CATALOG, buildRegistry, type CatalogModel } from '@cindy/model-providers';
import type { AgentKind } from '@cindy/maker-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ owner: {} as object | null,
  run: vi.fn(async () => undefined), values: vi.fn(), bootstrap: vi.fn(async () => undefined),
}));
vi.mock('../client/current', () => ({ getCurrentDbClientSnapshot: () => h.owner,
  getDbClient: () => ({ drizzle: { insert: () => ({ values: h.values }) } }) }));
vi.mock('../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: (id: string) => `/dialogue/${id}` }));
vi.mock('../../git-snapshot/projectGitBootstrap', () => ({ ensureProjectGitInitialized: h.bootstrap }));
vi.mock('../../maker-host/git-safety-settings-store', () => ({ readGitSafetySettings: () => ({ autoSnapshotEnabled: false, autoInitProjectGit: false }) }));
import { openSession, setSessionOpeningModelAdmission, type OpenedSessionRow, type SessionOpenBody } from '../sessionOpening';
import { createSessionExecutionResolver, resolveSessionExecutionSelection, type SessionExecutionResolverDeps } from '../../maker-ipc/sessionExecutionSelection';
import { createOrcaRemoteWorkerHost, createOrcaRemoteWorkerSessionOpener } from '../../maker-ipc/orcaRemoteWorkerHost';
import { buildLocalProviderRoutingContext, localAvailableModels, readOrcaWorkerProviderRoutingContext,
  readOrcaWorkerProviderRoutingContextSnapshot } from '../../maker-ipc/orcaProviderRoutingContext';
import { resolveWorkerCreationDefaults } from '../../maker-ipc/orcaWorkerDefaults';
import { createSessionOptionsReconciler } from '../../maker-ipc/sessionOptionsReconciler';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest';
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion';
import { parseOrcaRemoteLead } from '../../../shared/orcaRemoteWorker';

const remoteLead = {
  leadDeviceId: 'lead-device', leadDeviceName: 'Lead computer', leadSessionId: 'lead-1',
  leadTitle: 'Lead task', workerLabel: 'tester',
};
const remoteRequest = {
  sessionId: 'remote-worker', agentKind: 'codex' as const, model: 'model', providerId: 'connected',
  permissionMode: 'auto' as const, title: 'Worker task',
  lead: { leadSessionId: 'lead-1', leadTitle: 'Lead task', workerLabel: 'tester' },
};
function remoteOpener() {
  const bootstrapSession = vi.fn(async (_row: OpenedSessionRow, _assertCurrent: () => void) => undefined);
  const broadcastSessionCreated = vi.fn();
  const open = createOrcaRemoteWorkerSessionOpener({
    openSession,
    readLocalDraftDefault: () => undefined,
    readVisibleLocalModels: async () => [],
    discoverVisibleLocalModels: null,
    insertSession: async row => { await h.values(row).run(); },
    bootstrapSession, broadcastSessionCreated,
  });
  return { open, bootstrapSession, broadcastSessionCreated };
}

const body = { agentKind: 'codex' as const, model: 'model', providerId: 'connected', effort: '', fastMode: false,
  workspaceKind: 'dialogue' as const, permissionMode: 'ask', title: 'Normal task' };
beforeEach(() => {
  vi.clearAllMocks(); h.owner = {}; h.values.mockReturnValue({ run: h.run });
  h.bootstrap.mockResolvedValue(undefined);
  setSessionOpeningModelAdmission(async request => {
    const route = resolveSessionExecutionSelection({ selection: request,
      availableAgents: ['codex'], availableModels: [{ id: 'model', efforts: [] }], hasCindyAiApiKey: false,
      providerRouting: { availability: { 'claude-code': [], pi: [], codex: [{ id: 'connected', name: 'Connected', models: ['model'] }] },
        resolveDefaultProviderIdForModel: () => 'connected' } });
    return { ...request, model: route.model, providerId: route.providerId, effort: route.effort ?? '' };
  });
});
it('persists the selected project while initializing Git only in the execution directory', async () => {
  const opened = await openSession({ id: 'task', body: { ...body,
    workspaceKind: 'project', projectDir: '/product', workingDir: '/temporary/checkout' } });
  expect(h.values).toHaveBeenCalledWith(expect.objectContaining({ projectDir: '/product', workingDir: '/temporary/checkout' }));
  expect(opened.row.projectDir).toBe('/product');
  expect(h.bootstrap).toHaveBeenCalledWith(expect.objectContaining({ workingDir: '/temporary/checkout' }));
});
it.each(['desktop', 'plugin'] as const)('opens the same normal Session for %s without inventing model/permission defaults', async source => {
  const opened = await openSession({ id: 'session', body, source });
  expect(opened.row).toMatchObject({ id: 'session', model: 'model', providerId: 'connected', agentKind: 'codex',
    effort: '', permissionMode: 'ask', source, workingDir: '/dialogue/session' });
  expect(h.run).toHaveBeenCalledOnce();
});
it('persists a page Session without an Agent, model or directory', async () => {
  const admit = vi.fn(async () => { throw new Error('No models'); });
  setSessionOpeningModelAdmission(admit);
  await openSession({ id: 'page', source: 'plugin-page', body: { title: 'Page' } });
  expect(h.values).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: 'page', title: 'Page', source: 'plugin-page', model: '', agentKind: '', workingDir: null,
    projectDir: null, listMessageCount: 0,
  }));
  expect(admit).not.toHaveBeenCalled();
  expect(h.bootstrap).not.toHaveBeenCalled();
});
it('rejects an unavailable route before directory preparation and persistence', async () => {
  await expect(openSession({ body: { ...body, providerId: 'disconnected' } })).rejects.toThrow('供应商');
  expect(h.bootstrap).not.toHaveBeenCalled(); expect(h.values).not.toHaveBeenCalled();
});
it('keeps model checks for ordinary tasks, runtime starts and direct inserts during companion recovery', async () => {
  const missing = { ...body, providerId: 'disconnected' };
  const commit = vi.fn();
  const start = vi.fn();
  await expect(openSession({ body: missing, pendingCompanionModel: true }, commit)).rejects.toThrow('供应商');
  await expect(openSession({ body: missing, source: 'bot', pendingCompanionModel: true })).rejects.toThrow('供应商');
  await expect(openSession({ body: missing, source: 'bot', pendingCompanionModel: true, admitRuntime: start }, commit))
    .rejects.toThrow('供应商');
  await expect(openSession({ body: missing, source: 'bot' }, commit)).rejects.toThrow('供应商');
  expect(commit).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(h.values).not.toHaveBeenCalled();
});
it('commits a companion receipt with the admitted Session while sampling current permission after preparation', async () => {
  let permission = 'bypassPermissions';
  h.bootstrap.mockImplementationOnce(async () => { permission = 'plan'; });
  const commit = vi.fn(async (row: OpenedSessionRow) => ({ receiptSessionId: row.id, permission: row.permissionMode }));
  const opened = await openSession({ body, finalize: () => ({ permissionMode: permission, parentSessionId: 'parent' }) }, commit);
  expect(opened.value).toEqual({ receiptSessionId: opened.row.id, permission: 'plan' });
  expect(opened.row.parentSessionId).toBe('parent');
  expect(h.values).not.toHaveBeenCalled(); expect(commit).toHaveBeenCalledOnce();
});
it('does not retry a failed atomic commit as an ordinary insert', async () => {
  const commit = vi.fn(async () => { throw new Error('transaction failed'); });
  await expect(openSession({ body }, commit)).rejects.toThrow('transaction failed');
  expect(commit).toHaveBeenCalledOnce(); expect(h.values).not.toHaveBeenCalled();
});
it('rejects account changes during directory preparation before committing', async () => {
  h.bootstrap.mockImplementationOnce(async () => { h.owner = {}; });
  await expect(openSession({ body })).rejects.toThrow('账号已变化');
  expect(h.values).not.toHaveBeenCalled();
});

it('lets a queued commit recheck the account before its actual insert', async () => {
  await expect(openSession({ body }, async (_row, assertCurrent) => {
    await Promise.resolve();
    h.owner = {};
    assertCurrent();
    await h.run();
  })).rejects.toThrow('账号已变化');
  expect(h.run).not.toHaveBeenCalled();
});

it("leaves model admission to the computer running the agent when the task's agent runs elsewhere", async () => {
  const opened = await openSession({ id: 'device-task', body: { ...body, model: 'spark/qwen', providerId: 'spark', agentDeviceId: 'device-b' } });
  expect(opened.row).toMatchObject({ model: 'spark/qwen', providerId: 'spark', agentDeviceId: 'device-b' });
  expect(h.run).toHaveBeenCalledOnce();
});

it('passes an explicitly empty SSH effort through persistence and first startup', async () => {
  const bootstrap = vi.fn(async (row: OpenedSessionRow) => row.effort);
  const opened = await openSession(
    {
      id: 'ssh-no-effort',
      body: { ...body, remoteHostId: 'remote-mac', effort: '' },
    },
    bootstrap,
  );
  expect(opened.row).toMatchObject({ remoteHostId: 'remote-mac', effort: '' });
  expect(bootstrap).toHaveBeenCalledWith(
    expect.objectContaining({ remoteHostId: 'remote-mac', effort: '' }),
    expect.any(Function),
  );
  expect(opened.value).toBe('');
});

it('still admits the model here for a blank agent computer', async () => {
  await expect(openSession({ body: { ...body, providerId: 'disconnected', agentDeviceId: '  ' } })).rejects.toThrow('供应商');
  expect(h.values).not.toHaveBeenCalled();
});

it.each([undefined, '/execution/project'])('inserts the remote Worker identity atomically before Agent startup (directory=%s)', async workingDir => {
  const { open, bootstrapSession, broadcastSessionCreated } = remoteOpener();
  const result = await open({ ...remoteRequest, workingDir }, remoteLead);
  const persisted = h.values.mock.calls[0]![0] as OpenedSessionRow;
  expect(parseOrcaRemoteLead(persisted.orcaRemoteLead)).toEqual(remoteLead);
  expect(persisted).toMatchObject({ id: 'remote-worker', permissionMode: 'auto',
    workspaceKind: workingDir ? 'project' : 'dialogue', workingDir: workingDir ?? '/dialogue/remote-worker' });
  expect(bootstrapSession).toHaveBeenCalledWith(persisted, expect.any(Function));
  expect(h.run.mock.invocationCallOrder[0]).toBeLessThan(bootstrapSession.mock.invocationCallOrder[0]!);
  expect(bootstrapSession.mock.invocationCallOrder[0]).toBeLessThan(broadcastSessionCreated.mock.invocationCallOrder[0]!);
  expect(h.values).toHaveBeenCalledOnce();
  expect(result).toEqual({ agentKind: 'codex', model: 'model', workingDir: persisted.workingDir, effort: '', fastMode: false });
});

it.each(['medium', 'low', ''] as const)('returns the execution provider admitted effort %s', async effort => {
  setSessionOpeningModelAdmission(async request => {
    const route = resolveSessionExecutionSelection({ selection: request,
      availableAgents: ['codex'], availableModels: [{ id: 'model', efforts: ['high'], defaultEffort: 'high' }],
      hasCindyAiApiKey: false,
      providerRouting: {
        availability: { 'claude-code': [], pi: [], codex: [{ id: 'connected', name: 'Connected', models: ['model'],
          effortMetaByModel: { model: { efforts: effort ? [effort] : [], defaultEffort: effort || null } } }] },
        resolveDefaultProviderIdForModel: () => 'connected',
      },
    });
    return { ...request, effort: route.effort ?? '' };
  });
  const { open, bootstrapSession } = remoteOpener();
  await expect(open(remoteRequest, remoteLead)).resolves.toMatchObject({ effort });
  expect(h.values.mock.calls[0]![0]).toMatchObject({ effort });
  expect(bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ effort }), expect.any(Function));
});

it.each([
  [true, true, true],
  [true, false, false],
  [false, undefined, false],
] as const)('returns persisted Fast with provider support %s and requested Fast %s', async (supportsFast, requested, expected) => {
  setSessionOpeningModelAdmission(async request => {
    const route = resolveSessionExecutionSelection({ selection: request,
      availableAgents: ['codex'], availableModels: [{ id: 'model', efforts: [], supportsFastMode: true }],
      hasCindyAiApiKey: false,
      providerRouting: {
        availability: { 'claude-code': [], pi: [], codex: [{ id: 'connected', name: 'Connected', models: ['model'],
          fastModels: supportsFast ? ['model'] : [] }] },
        resolveDefaultProviderIdForModel: () => 'connected',
      },
    });
    return { ...request, model: route.model, providerId: route.providerId,
      effort: route.effort ?? '', fastMode: route.fastMode };
  });
  const { open, bootstrapSession } = remoteOpener();
  await expect(open({ ...remoteRequest, fastMode: requested }, remoteLead)).resolves.toMatchObject({ fastMode: expected });
  expect(h.values.mock.calls[0]![0]).toMatchObject({ fastMode: expected });
  expect(bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ fastMode: expected }), expect.any(Function));
});

it('keeps the current unsupported explicit Fast rejection before remote persistence', async () => {
  setSessionOpeningModelAdmission(async request => {
    const route = resolveSessionExecutionSelection({ selection: request,
      availableAgents: ['codex'], availableModels: [{ id: 'model', efforts: [], supportsFastMode: true }],
      hasCindyAiApiKey: false,
      providerRouting: {
        availability: { 'claude-code': [], pi: [], codex: [{ id: 'connected', name: 'Connected', models: ['model'], fastModels: [] }] },
        resolveDefaultProviderIdForModel: () => 'connected',
      },
    });
    return { ...request, model: route.model, providerId: route.providerId,
      effort: route.effort ?? '', fastMode: route.fastMode };
  });
  const { open, bootstrapSession } = remoteOpener();
  await expect(open({ ...remoteRequest, fastMode: true }, remoteLead)).rejects.toThrow('fast mode is not supported');
  expect(h.values).not.toHaveBeenCalled();
  expect(bootstrapSession).not.toHaveBeenCalled();
});

it('does not start or broadcast a remote Worker when its identity INSERT fails', async () => {
  h.run.mockRejectedValueOnce(new Error('INSERT failed'));
  const { open, bootstrapSession, broadcastSessionCreated } = remoteOpener();
  await expect(open(remoteRequest, remoteLead)).rejects.toThrow('INSERT failed');
  expect(bootstrapSession).not.toHaveBeenCalled();
  expect(broadcastSessionCreated).not.toHaveBeenCalled();
});

it('keeps a persisted remote Worker recognizable after startup fails or the host restarts', async () => {
  const { open, bootstrapSession, broadcastSessionCreated } = remoteOpener();
  bootstrapSession.mockRejectedValueOnce(new Error('startup interrupted'));
  const start = vi.fn(open);
  const deps = {
    getCaller: () => ({ controllerDeviceId: 'lead-device', controllerName: 'Lead computer' }),
    readSession: async () => {
      const row = h.values.mock.calls[0]?.[0] as OpenedSessionRow | undefined;
      return row ? { orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead),
        status: row.status ?? 'active',
        workingDir: row.workingDir ?? null, model: row.model, agentKind: 'codex' as const, effort: row.effort } : null;
    },
    openSession: start,
    writeRemoteLead: vi.fn(),
    withSessionLock: async <T,>(_id: string, task: () => Promise<T>) => task(),
    now: () => 1000,
  };
  await expect(createOrcaRemoteWorkerHost(deps).open(remoteRequest)).rejects.toThrow('startup interrupted');
  expect(broadcastSessionCreated).not.toHaveBeenCalled();
  await expect(createOrcaRemoteWorkerHost(deps).open(remoteRequest)).resolves.toMatchObject({ sessionId: 'remote-worker', model: 'model', effort: '' });
  expect(h.run).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  const foreign = createOrcaRemoteWorkerHost({ ...deps, getCaller: () => ({ controllerDeviceId: 'other-device' }) });
  await expect(foreign.open(remoteRequest)).rejects.toThrow('ALREADY_EXISTS');
});

it('does not start a persisted remote Worker in a replacement account', async () => {
  h.run.mockImplementationOnce(async () => { h.owner = {}; });
  const { open, bootstrapSession, broadcastSessionCreated } = remoteOpener();
  await expect(open(remoteRequest, remoteLead)).rejects.toThrow('账号已变化');
  expect(parseOrcaRemoteLead(h.values.mock.calls[0]![0].orcaRemoteLead)).toEqual(remoteLead);
  expect(bootstrapSession).not.toHaveBeenCalled();
  expect(broadcastSessionCreated).not.toHaveBeenCalled();
});

describe('visible provider defaults for new remote Workers', () => {
  const workerAgent = 'claude-code';
  const workerModel = 'deepseek/deepseek-v4-flash';
  const implicitRequest = { ...remoteRequest, agentKind: workerAgent, model: workerModel, providerId: undefined } as const;
  const modelLessRequest = { ...implicitRequest, model: undefined };
  const localDraft = { agentKind: workerAgent, model: workerModel, providerId: null, effort: 'high', fastMode: true } as const;
  type OpenerDeps = Parameters<typeof createOrcaRemoteWorkerSessionOpener>[0];
  type VisibleModelTuning = Partial<Pick<CatalogModel, 'efforts' | 'supportsFastMode'>>;

  function setupRoutes(hidden = ['qa-a'], modelHiddenOn?: string, visibleTuning?: VisibleModelTuning) {
    const providers = ['qa-a', 'qa-b'];
    const seed = BUNDLED_CATALOG.providers.find(provider => provider.id === 'xd')!;
    const model = { ...seed.models[workerAgent]![0]!, id: workerModel, defaultEnabled: true,
      efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: true } satisfies CatalogModel;
    const catalog = { ...BUNDLED_CATALOG, providers: providers.map(id => ({
      ...seed, id, models: { [workerAgent]: [id === 'qa-b' ? { ...model, ...visibleTuning } : model] },
    })) };
    const views = buildRegistry(catalog, { 'qa-a': true, 'qa-b': true });
    const admissionRouting = buildLocalProviderRoutingContext(views);
    const availableModels = [{ id: workerModel, displayName: model.name, efforts: model.efforts }];
    const listProviders = vi.fn(async () => views.map(view => ({ ...view, hidden: hidden.includes(view.id) })));
    const discovery = {
      providerService: { listProviders }, getCatalog: () => catalog,
      discoveryVisibility: (_agent: AgentKind, provider: string, id: string) => provider === modelHiddenOn && id === workerModel ? false : undefined,
    };
    const readLocalModels = async (agent: AgentKind, snapshotOnly: boolean) => {
      const routing = await (snapshotOnly
        ? readOrcaWorkerProviderRoutingContextSnapshot(discovery)
        : readOrcaWorkerProviderRoutingContext(discovery));
      return localAvailableModels(availableModels, routing.availability[agent], routing.resolveDefaultProviderIdForModel, agent);
    };
    const readVisibleLocalModels = vi.fn((agent: AgentKind) => readLocalModels(agent, true));
    const discoverVisibleLocalModels = vi.fn((agent: AgentKind) => readLocalModels(agent, false));
    const owner = h.owner;
    const captureOwner = () => () => {
      if (h.owner !== owner) throw new Error('[PRECONDITION_FAILED] Worker account changed');
    };
    const readLocalDraftDefault = vi.fn<SessionExecutionResolverDeps['readDefault']>();
    const resolveExecution = createSessionExecutionResolver({
      captureOwner, readCaller: vi.fn(), readDefault: readLocalDraftDefault,
      availableAgents: () => [workerAgent], availableModels: () => availableModels,
      readProviderRouting: async () => admissionRouting, hasCindyAiApiKey: () => false,
    });
    setSessionOpeningModelAdmission(async (selection, sourceSessionId) => {
      if (selection.agentKind === 'acp') return selection;
      const route = await resolveExecution(selection, sourceSessionId);
      return { ...selection, model: route.model, providerId: route.providerId, effort: route.effort ?? '', fastMode: route.fastMode };
    });
    const prepare = vi.fn<NonNullable<OpenerDeps['modelGroupStart']>['prepare']>().mockResolvedValue(null);
    const resolveAgentSelection = vi.fn<NonNullable<OpenerDeps['resolveAgentSelection']>>(async request =>
      ({ ...request, providerId: request.providerId ?? 'provider-on-other-computer' }));
    const resolveBotWorkerSpec = vi.fn<NonNullable<OpenerDeps['resolveBotWorkerSpec']>>(async botId => ({
      ok: true, botId, displayName: 'Test companion', agent: workerAgent, model: workerModel,
    }));
    const linkBotToCollabSession = vi.fn<NonNullable<OpenerDeps['linkBotToCollabSession']>>().mockResolvedValue(true);
    const admission = vi.fn<(selection: SessionOpenBody) => void>();
    const bootstrapSession = vi.fn<OpenerDeps['bootstrapSession']>();
    const storedRow = () => h.values.mock.calls.at(-1)?.[0] as OpenedSessionRow | undefined;
    const openerDeps: OpenerDeps = {
      openSession(input, commit) {
        admission(input.body);
        return openSession(input, commit);
      },
      readVisibleLocalModels, discoverVisibleLocalModels, readLocalDraftDefault, captureOwner, resolveAgentSelection, modelGroupStart: { prepare },
      resolveBotWorkerSpec, linkBotToCollabSession,
      insertSession: async (row: OpenedSessionRow) => { await h.values(row).run(); },
      bootstrapSession, broadcastSessionCreated: vi.fn(),
    };
    const createHost = () => createOrcaRemoteWorkerHost({
      getCaller: () => ({ controllerDeviceId: remoteLead.leadDeviceId }),
      readSession: async sessionId => {
        const row = storedRow();
        return row?.id === sessionId ? {
          status: 'active', orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead),
          workingDir: row.workingDir ?? null, agentKind: dbToMakerEngineKind(row.agentKind), model: row.model,
          providerId: row.providerId, agentDeviceId: row.agentDeviceId,
        } : null;
      },
      openSession: createOrcaRemoteWorkerSessionOpener(openerDeps),
      writeRemoteLead: vi.fn(),
      withSessionLock: async (_id, task) => task(),
      now: () => 1_000,
    });
    return { createHost, listProviders, readVisibleLocalModels, discoverVisibleLocalModels, readLocalDraftDefault,
      admission, bootstrapSession, prepare, resolveAgentSelection,
      linkBotToCollabSession, storedRow };
  }

  it.each(['remote-default', 'explicit'] as const)('persists and starts the visible route from %s Worker creation', async source => {
    const fixture = setupRoutes();
    const choice = { agent: workerAgent, model: workerModel } as const;
    const resolved = await resolveWorkerCreationDefaults({
      leadSessionId: remoteLead.leadSessionId, role: 'tester', label: 'test', executionDeviceId: 'worker-computer',
      ...(source === 'remote-default' ? { useCreationPrefs: true } : choice),
    }, {
      id: remoteLead.leadSessionId, agentKind: 'codex', model: workerModel, providerId: 'qa-a', workspaceKind: 'dialogue',
      workingDir: null, effort: null, permissionMode: 'auto', fastMode: false, remoteHostId: null,
    }, { getProviderRoutingContext: vi.fn(), getAvailableModels: vi.fn() }, choice);
    expect(resolved).toMatchObject({ ok: true, defaults: { source } });
    if (!resolved.ok) throw new Error(resolved.message);
    const { agent, model, providerId } = resolved.params;
    expect(providerId).toBeUndefined();
    await fixture.createHost().open({ ...implicitRequest, agentKind: agent, model, providerId });
    expect(fixture.storedRow()).toMatchObject({ model: workerModel, providerId: 'qa-b' });
    expect(fixture.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'qa-b' }), expect.any(Function));
    expect(fixture.readVisibleLocalModels).toHaveBeenCalledExactlyOnceWith(workerAgent);
    expect(fixture.discoverVisibleLocalModels).not.toHaveBeenCalled();
  });

  it('skips a model hidden on one provider while that provider is still visible', async () => {
    const fixture = setupRoutes([], 'qa-a');
    await fixture.createHost().open(implicitRequest);
    expect(fixture.storedRow()?.providerId).toBe('qa-b');
  });

  it('opens with the visible provider found by discovery after a snapshot miss', async () => {
    const fixture = setupRoutes();
    fixture.listProviders.mockResolvedValueOnce([]);
    fixture.readLocalDraftDefault.mockReturnValue(localDraft);
    await fixture.createHost().open(implicitRequest);
    expect(fixture.listProviders).toHaveBeenCalledTimes(2);
    expect(fixture.listProviders).toHaveBeenNthCalledWith(1, expect.objectContaining({ snapshotOnly: true, allowSideEffects: false }));
    expect(fixture.listProviders).toHaveBeenNthCalledWith(2, expect.objectContaining({ waitForDiscovery: true, allowSideEffects: true }));
    const selected = { model: workerModel, providerId: 'qa-b', effort: 'high', fastMode: true };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
  });

  it('rejects a model still hidden after discovery before opening a session', async () => {
    const fixture = setupRoutes(['qa-a', 'qa-b']);
    fixture.listProviders.mockResolvedValueOnce([]);
    await expect(fixture.createHost().open(implicitRequest)).rejects.toMatchObject({ code: 'PROVIDER_ROUTE_UNAVAILABLE' });
    expect(fixture.discoverVisibleLocalModels).toHaveBeenCalledExactlyOnceWith(workerAgent, expect.any(Function));
    expect(fixture.admission).not.toHaveBeenCalled();
    expect(h.values).not.toHaveBeenCalled();
    expect(fixture.bootstrapSession).not.toHaveBeenCalled();
  });

  it('rejects an account change during discovery before opening a session', async () => {
    const fixture = setupRoutes();
    fixture.listProviders.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      await Promise.resolve();
      h.owner = {};
      return [];
    });
    await expect(fixture.createHost().open(implicitRequest)).rejects.toThrow('[PRECONDITION_FAILED] Worker account changed');
    expect(fixture.discoverVisibleLocalModels).toHaveBeenCalledExactlyOnceWith(workerAgent, expect.any(Function));
    expect(fixture.admission).not.toHaveBeenCalled();
    expect(h.values).not.toHaveBeenCalled();
    expect(fixture.bootstrapSession).not.toHaveBeenCalled();
  });

  it.each([null, 'qa-a'])('inherits options for the requested model with draft provider %s', async providerId => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId });
    await fixture.createHost().open(implicitRequest);
    const selected = { model: workerModel, providerId: 'qa-b', effort: 'high', fastMode: true };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
    expect(fixture.readVisibleLocalModels).toHaveBeenCalledExactlyOnceWith(workerAgent);
  });

  it.each([
    { options: { effort: 'low' }, expected: { effort: 'low', fastMode: true } },
    { options: { fastMode: false }, expected: { effort: 'high', fastMode: false } },
  ] as const)('keeps requested options $options while inheriting the omitted option', async ({ options, expected }) => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue(localDraft);
    await fixture.createHost().open({ ...implicitRequest, ...options });
    const selected = { model: workerModel, providerId: 'qa-b', ...expected };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
  });

  it.each([
    { options: {}, expectedFast: true },
    { options: { fastMode: false, useCompanionModelDefaults: true }, expectedFast: false },
  ] as const)('inherits matched tuning for a companion with a requested model ($options)', async ({ options, expectedFast }) => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId: 'qa-b' });
    const botId = 'bot_qa';
    await fixture.createHost().open({ ...implicitRequest, botId, ...options });
    const selected = { model: workerModel, providerId: 'qa-b', effort: 'high', fastMode: expectedFast };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
    expect(fixture.linkBotToCollabSession).toHaveBeenCalledExactlyOnceWith(botId, implicitRequest.sessionId);
  });

  it('uses the companion model defaults when the request takes its model from the companion', async () => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId: 'qa-b' });
    await fixture.createHost().open({ ...modelLessRequest, botId: 'bot_qa', useCompanionModelDefaults: true });
    const selected = { model: workerModel, providerId: 'qa-b', effort: 'low', fastMode: false };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
    expect(fixture.readLocalDraftDefault).not.toHaveBeenCalled();
  });

  describe.each([
    { missingCapability: 'high effort', tuning: { efforts: ['low'] } satisfies VisibleModelTuning,
      draftOptions: { fastMode: false }, explicitOptions: { effort: 'high' },
      compatibleOptions: { effort: 'low', fastMode: true }, message: 'effort "high" not supported' },
    { missingCapability: 'Fast', tuning: { supportsFastMode: false },
      draftOptions: { effort: 'low' }, explicitOptions: { fastMode: true },
      compatibleOptions: { effort: 'high', fastMode: false }, message: 'fast mode is not supported' },
  ] as const)('visible source without $missingCapability', ({ tuning, draftOptions, explicitOptions, compatibleOptions, message }) => {
    it.each([implicitRequest, modelLessRequest])('uses provider defaults for the incompatible draft setting (model=$model)', async request => {
      const fixture = setupRoutes(['qa-a'], undefined, tuning);
      fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId: request.model ? 'qa-a' : null, ...draftOptions });
      await fixture.createHost().open(request);
      const selected = { model: workerModel, providerId: 'qa-b', effort: 'low', fastMode: false };
      expect(fixture.storedRow()).toMatchObject(selected);
      expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
      expect(fixture.readVisibleLocalModels).toHaveBeenCalledExactlyOnceWith(workerAgent);
    });

    it('inherits the compatible setting from the same draft', async () => {
      const fixture = setupRoutes(['qa-a'], undefined, tuning);
      fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId: 'qa-a' });
      await fixture.createHost().open(implicitRequest);
      const selected = { model: workerModel, providerId: 'qa-b', ...compatibleOptions };
      expect(fixture.storedRow()).toMatchObject(selected);
      expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
    });

    it('rejects the same incompatible setting when explicitly requested', async () => {
      const fixture = setupRoutes(['qa-a'], undefined, tuning);
      fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId: 'qa-a', ...draftOptions });
      await expect(fixture.createHost().open({ ...implicitRequest, ...explicitOptions })).rejects.toMatchObject({
        code: 'INVALID_ARGS', message: expect.stringContaining(message),
      });
      expect(h.values).not.toHaveBeenCalled();
      expect(fixture.bootstrapSession).not.toHaveBeenCalled();
    });
  });

  it.each([
    { model: 'another-model' },
    { agentKind: 'codex' },
  ] as const)('uses model defaults for a nonmatching draft (%j)', async draft => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, ...draft });
    await fixture.createHost().open(implicitRequest);
    const selected = { model: workerModel, providerId: 'qa-b', effort: 'low', fastMode: false };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
  });

  it('uses the visible source when the running computer remembers a model but no provider', async () => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue(localDraft);
    await fixture.createHost().open(modelLessRequest);
    const selected = { model: workerModel, providerId: 'qa-b', effort: 'high', fastMode: true };
    expect(fixture.storedRow()).toMatchObject(selected);
    expect(fixture.bootstrapSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(selected), expect.any(Function));
    expect(fixture.readVisibleLocalModels).toHaveBeenCalledExactlyOnceWith(workerAgent);
  });

  it('rejects a fully hidden remembered model before opening or bootstrapping', async () => {
    const fixture = setupRoutes(['qa-a', 'qa-b']);
    fixture.readLocalDraftDefault.mockReturnValue(localDraft);
    await expect(fixture.createHost().open(modelLessRequest)).rejects.toMatchObject({ code: 'PROVIDER_ROUTE_UNAVAILABLE' });
    expect(fixture.admission).not.toHaveBeenCalled();
    expect(h.values).not.toHaveBeenCalled();
    expect(fixture.bootstrapSession).not.toHaveBeenCalled();
  });

  it('uses a remembered provider for the same engine even when all providers are hidden', async () => {
    const fixture = setupRoutes(['qa-a', 'qa-b']);
    fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, providerId: 'qa-a' });
    await fixture.createHost().open({ ...modelLessRequest, effort: 'low', fastMode: false });
    expect(fixture.storedRow()).toMatchObject({ providerId: 'qa-a', effort: 'low', fastMode: false });
    expect(fixture.readVisibleLocalModels).not.toHaveBeenCalled();
  });

  it('takes only the model from another engine’s remembered route', async () => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue({ ...localDraft, agentKind: 'codex', providerId: 'qa-a' });
    await fixture.createHost().open(modelLessRequest);
    expect(fixture.storedRow()).toMatchObject({ model: workerModel, providerId: 'qa-b', effort: 'low', fastMode: false });
  });

  it('keeps an explicit hidden provider and reuses its persisted route after both providers are hidden', async () => {
    const hidden = ['qa-a'];
    const fixture = setupRoutes(hidden);
    await fixture.createHost().open({ ...implicitRequest, providerId: 'qa-a' });
    expect(fixture.storedRow()?.providerId).toBe('qa-a');
    hidden.push('qa-b');
    await expect(fixture.createHost().open(modelLessRequest)).resolves.toMatchObject({ sessionId: implicitRequest.sessionId });
    const resumed: MakerSessionCreateOpts = {
      agentKind: workerAgent, model: workerModel, providerId: 'qa-b', workingDir: '/dialogue/remote-worker',
    };
    const reconcile = createSessionOptionsReconciler({ log: { warn: vi.fn() }, readSession: async () => fixture.storedRow() });
    await reconcile(implicitRequest.sessionId, resumed);
    expect(resumed.providerId).toBe('qa-a');
    expect(fixture.readVisibleLocalModels).not.toHaveBeenCalled();
    expect(fixture.discoverVisibleLocalModels).not.toHaveBeenCalled();
    expect(fixture.readLocalDraftDefault).not.toHaveBeenCalled();
    expect(h.run).toHaveBeenCalledOnce();
    expect(fixture.bootstrapSession).toHaveBeenCalledOnce();
  });

  it.each(['routed', 'missing'])('keeps the %s model group path with a backup model', async group => {
    const fixture = setupRoutes();
    if (group === 'routed') fixture.prepare.mockResolvedValueOnce({ token: 'group-receipt',
      route: { agentKind: 'cc', model: workerModel, providerId: 'qa-a', agentDeviceId: null } });
    await fixture.createHost().open({ ...implicitRequest, modelGroup: group });
    expect(fixture.storedRow()?.providerId).toBe('qa-a');
    expect(fixture.prepare).toHaveBeenCalledOnce();
    expect(fixture.readVisibleLocalModels).not.toHaveBeenCalled();
  });

  it.each([
    { agentDeviceId: 'supplier-computer', providerId: undefined, expected: 'provider-on-other-computer' },
    { agentKind: 'acp', providerId: 'acp-plugin:fixture:engine', expected: 'acp-plugin:fixture:engine' },
  ])('keeps a separate Agent route %j outside the local catalog', async ({ expected, ...selection }) => {
    const fixture = setupRoutes(['qa-a', 'qa-b']);
    await fixture.createHost().open({ ...implicitRequest, ...selection });
    expect(fixture.resolveAgentSelection).toHaveBeenCalledOnce();
    expect(fixture.storedRow()?.providerId).toBe(expected);
    expect(fixture.readVisibleLocalModels).not.toHaveBeenCalled();
  });

  it.each([undefined, { ...localDraft, providerId: 'qa-a' }])('rejects a fully hidden requested model before opening (draft=%j)', async draft => {
    const fixture = setupRoutes(['qa-a', 'qa-b']);
    fixture.readLocalDraftDefault.mockReturnValue(draft);
    await expect(fixture.createHost().open(implicitRequest)).rejects.toMatchObject({
      code: 'PROVIDER_ROUTE_UNAVAILABLE', message: '[PROVIDER_ROUTE_UNAVAILABLE] Choose a visible Worker model',
    });
    expect(fixture.admission).not.toHaveBeenCalled();
    expect(h.values).not.toHaveBeenCalled();
    expect(fixture.bootstrapSession).not.toHaveBeenCalled();
  });

  it.each([implicitRequest, modelLessRequest])('rejects an account change during catalog lookup (model=$model)', async request => {
    const fixture = setupRoutes();
    if (!request.model) fixture.readLocalDraftDefault.mockReturnValue(localDraft);
    fixture.readVisibleLocalModels.mockImplementationOnce(async () => {
      await Promise.resolve();
      h.owner = {};
      return [];
    });
    await expect(fixture.createHost().open(request)).rejects.toThrow('[PRECONDITION_FAILED] Worker account changed');
    expect(fixture.discoverVisibleLocalModels).not.toHaveBeenCalled();
    expect(fixture.admission).not.toHaveBeenCalled();
    expect(h.values).not.toHaveBeenCalled();
  });

  it('propagates a failed snapshot without falling through to unfiltered admission', async () => {
    const fixture = setupRoutes();
    fixture.readVisibleLocalModels.mockRejectedValueOnce(new Error('catalog snapshot failed'));
    await expect(fixture.createHost().open(implicitRequest)).rejects.toThrow('catalog snapshot failed');
    expect(fixture.discoverVisibleLocalModels).not.toHaveBeenCalled();
    expect(fixture.admission).not.toHaveBeenCalled();
    expect(h.values).not.toHaveBeenCalled();
  });

  it('keeps the ordinary session admission default independent of Worker visibility', async () => {
    const fixture = setupRoutes();
    fixture.readLocalDraftDefault.mockReturnValue(localDraft);
    const opened = await openSession({ body: { ...body, agentKind: 'cc', model: undefined, providerId: undefined } });
    expect(opened.row.providerId).toBe('qa-a');
    expect(fixture.readVisibleLocalModels).not.toHaveBeenCalled();
  });
});

it('keeps explicit unsupported effort rejected with INVALID_ARGS while omitUnsupportedEffort strips only unsupported effort', async () => {
  await expect(openSession({ body: { ...body, effort: 'low' } })).rejects.toMatchObject({
    name: 'SessionEffortUnsupportedError',
    code: 'INVALID_ARGS',
    message: expect.stringContaining('effort "low" not supported by model "model". valid: none'),
  });
  expect(h.bootstrap).not.toHaveBeenCalled();
  expect(h.values).not.toHaveBeenCalled();

  const piRouting = {
    availability: {
      'claude-code': [],
      codex: [],
      pi: [{
        id: 'custom-pi',
        name: 'Custom Pi',
        models: ['no-effort', 'partial-effort', 'unknown-effort'],
        effortMetaByModel: {
          'no-effort': { efforts: [], defaultEffort: null },
          'partial-effort': { efforts: ['medium', 'high'], defaultEffort: null },
          'unknown-effort': { efforts: [], defaultEffort: null, effortsUnknown: true },
        },
      }],
    },
    resolveDefaultProviderIdForModel: () => 'custom-pi',
  };
  const piModels = [
    { id: 'no-effort', efforts: ['low'] },
    { id: 'partial-effort', efforts: ['low', 'medium', 'high'] },
    { id: 'unknown-effort', efforts: [] },
  ];

  expect(() => resolveSessionExecutionSelection({
    selection: { agentKind: 'pi', model: 'partial-effort', providerId: 'custom-pi', effort: 'low' },
    availableAgents: ['pi'],
    availableModels: piModels,
    providerRouting: piRouting,
    hasCindyAiApiKey: false,
  })).toThrow(/effort "low" not supported by model "partial-effort"\. valid: medium, high/);

  expect(resolveSessionExecutionSelection({
    selection: { agentKind: 'pi', model: 'no-effort', providerId: 'custom-pi', effort: 'low' },
    availableAgents: ['pi'],
    availableModels: piModels,
    providerRouting: piRouting,
    hasCindyAiApiKey: false,
    omitUnsupportedEffort: true,
  })).toEqual({
    agentKind: 'pi',
    model: 'no-effort',
    providerId: 'custom-pi',
    effort: undefined,
    fastMode: false,
  });

  expect(resolveSessionExecutionSelection({
    selection: { agentKind: 'pi', model: 'partial-effort', providerId: 'custom-pi', effort: 'low' },
    availableAgents: ['pi'],
    availableModels: piModels,
    providerRouting: piRouting,
    hasCindyAiApiKey: false,
    omitUnsupportedEffort: true,
  })).toEqual({
    agentKind: 'pi',
    model: 'partial-effort',
    providerId: 'custom-pi',
    effort: undefined,
    fastMode: false,
  });

  expect(resolveSessionExecutionSelection({
    selection: { agentKind: 'pi', model: 'partial-effort', providerId: 'custom-pi', effort: 'high' },
    availableAgents: ['pi'],
    availableModels: piModels,
    providerRouting: piRouting,
    hasCindyAiApiKey: false,
    omitUnsupportedEffort: true,
  })).toEqual({
    agentKind: 'pi',
    model: 'partial-effort',
    providerId: 'custom-pi',
    effort: 'high',
    fastMode: false,
  });

  expect(resolveSessionExecutionSelection({
    selection: { agentKind: 'pi', model: 'unknown-effort', providerId: 'custom-pi', effort: 'low' },
    availableAgents: ['pi'],
    availableModels: piModels,
    providerRouting: piRouting,
    hasCindyAiApiKey: false,
    omitUnsupportedEffort: true,
  })).toEqual({
    agentKind: 'pi',
    model: 'unknown-effort',
    providerId: 'custom-pi',
    effort: 'low',
    fastMode: false,
  });
});
