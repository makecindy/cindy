import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import type { ModelGroupsConfig } from '../../../shared/modelGroups.js';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status.js';
import { createModelGroupResolver } from '../../model-groups/resolver.js';
import { createModelGroupSessionStart } from '../../model-groups/sessionStart.js';
import type { DispatchWorkerTaskResult } from '../orcaTeamService.js';
import type { MakerSessionCreateOpts } from '../sessionRequest.js';
import {
  createOrcaWorkerCreationService,
  type OrcaWorkerCreationDeps,
  type OrcaWorkerProviderRoutingContext,
} from '../orcaWorkerCreationService.js';

const capturedLogs = vi.hoisted(() => [] as Array<{
  scope: string;
  level: string;
  msg: string;
  meta?: unknown;
}>);
vi.mock('../../logger.js', () => ({
  createLogger: (scope: string) => Object.fromEntries(
    ['trace', 'debug', 'info', 'warn', 'error'].map(level => [level, (msg: string, meta?: unknown) => {
      capturedLogs.push({ scope, level, msg, meta });
    }]),
  ),
}));

const NOW = Date.UTC(2026, 11, 16, 6, 0, 0);
const ROUTE_ID = 'route-high';
const PROVIDER_ID = 'test-gateway';
const MODEL_ID = 'test-chat-model';

function view(options: { efforts?: string[]; suspended?: boolean; model?: boolean } = {}): ProviderView {
  const efforts = options.efforts ?? ['low', 'high'];
  return {
    id: PROVIDER_ID,
    name: 'Test Gateway',
    source: 'user',
    connected: true,
    ...(options.suspended ? { suspended: true } : {}),
    agents: ['claude-code'],
    routing: { 'claude-code': { enabled: true } },
    models: {
      'claude-code': options.model === false ? [] : [{
        id: MODEL_ID,
        name: 'Test Chat Model',
        mode: 'chat',
        efforts,
        defaultEffort: 'low',
      }],
    },
  } as unknown as ProviderView;
}

function routeConfig(): ModelGroupsConfig {
  return {
    routes: [{
      id: ROUTE_ID,
      name: 'Route High',
      strategy: 'expiring',
      effort: 'high',
      candidates: [{ agentKind: 'cc', providerId: PROVIDER_ID, model: MODEL_ID }],
    }],
  };
}

function setupMain(options: {
  views?: ProviderView[];
  agents?: string[];
  modelEfforts?: string[];
  routeExists?: boolean;
  failViews?: boolean;
} = {}) {
  const config = routeConfig();
  if (options.routeExists === false) config.routes = [];
  const resolver = createModelGroupResolver({
    config: () => config,
    views: async () => {
      if (options.failViews) throw new Error('catalog read failed');
      return options.views ?? [view()];
    },
    agents: () => options.agents ?? ['claude-code'],
    harnessInstalled: async () => true,
    quotaWindows: async () => new Map(),
    scope: () => 'owner',
    now: () => NOW,
  });
  let token = 0;
  const start = createModelGroupSessionStart({
    resolve: resolver.resolve,
    commit: resolver.commit,
    discardDecision: resolver.discard,
    bind: vi.fn(),
    writeNote: vi.fn(),
    t: key => key,
    locale: () => 'en',
    locationName: () => '',
    now: () => NOW,
    createToken: () => `tok-${++token}`,
  });
  const efforts = options.modelEfforts ?? view().models['claude-code']![0]!.efforts;
  const routing: OrcaWorkerProviderRoutingContext = {
    availability: {
      'claude-code': [{
        id: PROVIDER_ID,
        name: 'Test Gateway',
        models: [MODEL_ID],
        effortMetaByModel: { [MODEL_ID]: { efforts, defaultEffort: 'low' } },
      }],
      codex: [],
      pi: [],
    },
    resolveDefaultProviderIdForModel: (agent, model) => agent === 'claude-code' && model === MODEL_ID ? PROVIDER_ID : null,
  };
  let sessionCounter = 0;
  const deps: OrcaWorkerCreationDeps = {
    getActiveTeamByLead: vi.fn(async () => ({ id: 'team-1', leadSessionId: 'lead-1' })),
    listWorkersByLead: vi.fn(async () => []),
    isActiveWorkerStatus: vi.fn(isActiveWorkerStatus),
    readCollaborationSettings: vi.fn(() => ({ workerSoftLimit: 3, workerHardLimit: 5 })),
    getLeadSessionRow: vi.fn(async () => ({
      id: 'lead-1',
      agentKind: 'claude-code' as const,
      workspaceKind: 'dialogue' as const,
      workingDir: '',
      model: 'default-chat-model',
      effort: 'medium',
      permissionMode: 'default',
      fastMode: false,
      providerId: 'xd',
      remoteHostId: null,
    })),
    getWorkerDefaults: vi.fn(() => ({})),
    getWorkerPermissionMode: vi.fn(() => 'auto' as const),
    resolveWorkerWorkingDir: vi.fn(async (dir: string) => dir),
    getAvailableModels: vi.fn((agent: AgentKind) => agent === 'claude-code'
      ? [{ id: MODEL_ID, efforts, defaultEffort: 'low', supportsFastMode: false }]
      : []),
    getProviderRoutingContext: vi.fn(async () => routing),
    readClaudeApiKey: vi.fn(() => 'sk-test'),
    reserveWorkerCreation: vi.fn(async () => ({ ok: true as const, occupiedSlotsBefore: 0 })),
    renewWorkerCreationReservation: vi.fn(async () => true),
    releaseWorkerCreationReservation: vi.fn(async () => undefined),
    createId: vi.fn(() => `worker-${sessionCounter}`),
    createSessionId: vi.fn(() => `worker-session-${++sessionCounter}`),
    buildCreateOptsWithStderr: vi.fn((opts: MakerSessionCreateOpts) => opts),
    bootstrapSession: vi.fn(async (opts: Record<string, unknown>) => ({
      session: { id: String(opts.id), agentKind: opts.agentKind as AgentKind },
      didInjectOrcaInstructions: true,
      didInjectProjectContext: false,
    })),
    warmPluginEnginePoolAccounts: vi.fn(async () => undefined),
    addOrUpdateWorker: vi.fn(async () => undefined),
    markOrcaRoleIfNeeded: vi.fn(async () => undefined),
    dispatchWorkerTask: vi.fn(async (params) => ({
      dispatched: true,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: params.dispatchMeta.source,
        dispatched: true,
      },
      agentKind: 'claude-code',
      wakeKind: 'resumed',
      targetTitle: 'Worker',
      targetLastUserSendAt: null,
    }) satisfies DispatchWorkerTaskResult),
    broadcastSessionCreated: vi.fn(),
    broadcastOrcaWorkerChanged: vi.fn(),
    closeWorkerSession: vi.fn(async () => undefined),
    archiveWorkerSession: vi.fn(async () => undefined),
    forgetWorkerSession: vi.fn(),
    removeWorker: vi.fn(async () => undefined),
    modelGroupStart: start,
    getCreationSelection: vi.fn(() => null),
  };
  return { service: createOrcaWorkerCreationService(deps), deps, config };
}

function routeWorkerRequest() {
  return {
    leadSessionId: 'lead-1',
    role: 'reviewer',
    label: 'reviewer-3',
    agent: 'claude-code' as const,
    model: MODEL_ID,
    providerId: PROVIDER_ID,
    effort: 'low' as const,
    modelGroup: ROUTE_ID,
    routeTaskEffort: null,
  };
}

const FIXED_REASONS = new Set([
  'route-missing-fallback',
  'route-missing-failed',
  'route-resolve-failed-fallback',
  'route-resolve-failed-failed',
  'route-unavailable-fallback',
  'route-unavailable-failed',
  'route-routed-explicit-effort',
  'route-routed-without-effort',
  'route-routed-effort-low',
  'route-routed-effort-medium',
  'route-routed-effort-high',
  'route-routed-effort-other',
]);

function routeDiagnostics() {
  return capturedLogs.filter(entry => entry.scope === 'orca-worker-route-effort' && entry.level === 'info' && entry.msg === 'Worker route resolution');
}

function existingLogs() {
  const diagnostics = new Set(routeDiagnostics());
  return capturedLogs.filter(entry => !diagnostics.has(entry));
}

function expectFixedDiagnostic(entry: (typeof capturedLogs)[number] | undefined, reason: string) {
  expect(entry).toEqual({
    scope: 'orca-worker-route-effort',
    level: 'info',
    msg: 'Worker route resolution',
    meta: { stage: 'worker-create-route', reason },
  });
  expect(FIXED_REASONS.has(reason)).toBe(true);
  expect(Object.keys(entry!.meta as object).sort()).toEqual(['reason', 'stage']);
}

beforeEach(() => {
  capturedLogs.length = 0;
});

describe('Worker route resolution diagnostic', () => {
  it('logs only fixed stage and reason enums for the exact route-default request', async () => {
    const { service, deps } = setupMain();
    const result = await service.createWorker(routeWorkerRequest());
    expect(result).toMatchObject({ ok: true, resolved: { effort: 'high', modelGroup: ROUTE_ID } });
    expect(deps.bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high' }));
    const diagnostics = routeDiagnostics();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual({
      scope: 'orca-worker-route-effort',
      level: 'info',
      msg: 'Worker route resolution',
      meta: { stage: 'worker-create-route', reason: 'route-routed-effort-high' },
    });
    expect(Object.keys(diagnostics[0]!.meta as object).sort()).toEqual(['reason', 'stage']);
  });

  it('logs a routed-low reason when the resolver clamps or chooses low without an explicit task effort', async () => {
    const { service, config } = setupMain();
    config.routes[0]!.candidates[0] = { ...config.routes[0]!.candidates[0]!, effort: 'low' };
    const result = await service.createWorker(routeWorkerRequest());
    expect(result).toMatchObject({ ok: true, resolved: { effort: 'low', modelGroup: ROUTE_ID } });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-routed-effort-low',
    });
  });

  it('logs an explicit-effort reason when caller supplies route task effort', async () => {
    const { service } = setupMain();
    const result = await service.createWorker({ ...routeWorkerRequest(), routeTaskEffort: 'low' });
    expect(result).toMatchObject({ ok: true, resolved: { effort: 'low', modelGroup: ROUTE_ID } });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-routed-explicit-effort',
    });
  });

  it('logs a without-effort reason when supported efforts are unknown and the resolver drops route effort', async () => {
    const { service } = setupMain({ views: [view({ efforts: [] })], modelEfforts: [] });
    const result = await service.createWorker(routeWorkerRequest());
    expect(result).toMatchObject({ ok: true, resolved: { effort: 'low', modelGroup: ROUTE_ID } });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-routed-without-effort',
    });
  });

  it('logs fallback reasons when the route has no available source', async () => {
    const { service } = setupMain({ views: [view({ suspended: true })] });
    const result = await service.createWorker(routeWorkerRequest());
    expect(result).toMatchObject({ ok: true, resolved: { model: MODEL_ID, providerId: PROVIDER_ID, effort: 'low' } });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-unavailable-fallback',
    });
  });

  it('logs fallback reasons when the route model is absent from the resolver catalog', async () => {
    const { service } = setupMain({ views: [view({ model: false })] });
    const result = await service.createWorker(routeWorkerRequest());
    expect(result).toMatchObject({ ok: true, resolved: { model: MODEL_ID, providerId: PROVIDER_ID, effort: 'low' } });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-unavailable-fallback',
    });
  });

  it('logs failed reasons when an unavailable route has no explicit fallback agent', async () => {
    const { service } = setupMain({ views: [view({ suspended: true })] });
    const result = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      label: 'reviewer-4',
      modelGroup: ROUTE_ID,
      routeTaskEffort: null,
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-unavailable-failed',
    });
  });

  it('logs missing reasons when the route configuration cannot be found', async () => {
    const { service } = setupMain({ routeExists: false });
    const fallback = await service.createWorker(routeWorkerRequest());
    expect(fallback).toMatchObject({ ok: true, resolved: { effort: 'low' } });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-missing-fallback',
    });
    capturedLogs.length = 0;
    const failed = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      label: 'reviewer-5',
      modelGroup: ROUTE_ID,
      routeTaskEffort: null,
    });
    expect(failed).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
    expect(routeDiagnostics()[0]?.meta).toEqual({
      stage: 'worker-create-route',
      reason: 'route-missing-failed',
    });
  });

  it('logs a resolve-failed reason and keeps the existing prepare warning when the resolver throws', async () => {
    const { service } = setupMain({ failViews: true });
    const fallback = await service.createWorker(routeWorkerRequest());
    expect(fallback).toMatchObject({ ok: true, resolved: { model: MODEL_ID, providerId: PROVIDER_ID, effort: 'low' } });
    expect(existingLogs()).toEqual([{
      scope: 'model-groups:session-start',
      level: 'warn',
      msg: 'model group prepare failed; creating the task on its saved model',
      meta: { error: 'catalog read failed' },
    }]);
    expectFixedDiagnostic(routeDiagnostics()[0], 'route-resolve-failed-fallback');
    expect(JSON.stringify(routeDiagnostics()[0]!.meta)).not.toContain('catalog read failed');

    capturedLogs.length = 0;
    const failed = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'reviewer',
      label: 'reviewer-6',
      modelGroup: ROUTE_ID,
      routeTaskEffort: null,
    });
    expect(failed).toMatchObject({ ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE' });
    expect(existingLogs()).toHaveLength(1);
    expectFixedDiagnostic(routeDiagnostics()[0], 'route-resolve-failed-failed');
  });

  it('shows existing logs cannot distinguish the routed, unavailable, and missing paths', async () => {
    const scenarios = [
      {
        name: 'routed-high',
        setup: () => setupMain(),
        reason: 'route-routed-effort-high',
      },
      {
        name: 'routed-low',
        setup: () => {
          const prepared = setupMain();
          prepared.config.routes[0]!.candidates[0] = { ...prepared.config.routes[0]!.candidates[0]!, effort: 'low' };
          return prepared;
        },
        reason: 'route-routed-effort-low',
      },
      {
        name: 'routed-without-effort',
        setup: () => setupMain({ views: [view({ efforts: [] })], modelEfforts: [] }),
        reason: 'route-routed-without-effort',
      },
      {
        name: 'unavailable-fallback',
        setup: () => setupMain({ views: [view({ suspended: true })] }),
        reason: 'route-unavailable-fallback',
      },
      {
        name: 'missing-fallback',
        setup: () => setupMain({ routeExists: false }),
        reason: 'route-missing-fallback',
      },
    ];
    const baselines: Array<{ name: string; logs: typeof capturedLogs }> = [];
    const reasons: string[] = [];
    for (const scenario of scenarios) {
      capturedLogs.length = 0;
      const { service } = scenario.setup();
      const result = await service.createWorker(routeWorkerRequest());
      expect(result).toMatchObject({ ok: true });
      baselines.push({ name: scenario.name, logs: existingLogs() });
      expect(routeDiagnostics()).toHaveLength(1);
      expectFixedDiagnostic(routeDiagnostics()[0], scenario.reason);
      reasons.push((routeDiagnostics()[0]!.meta as { reason: string }).reason);
    }
    expect(baselines.every(item => item.logs.length === 0)).toBe(true);
    expect(new Set(baselines.map(item => JSON.stringify(item.logs))).size).toBe(1);
    expect(new Set(reasons).size).toBe(scenarios.length);
  });
});
