import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, EngineKind, Maker, Session } from '@cindy/maker-core';
import type { FireContext, Schedule } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbToMakerEngineKind, makerToDbEngineKind } from '../../../shared/agentKindConversion';
import { modelGroupCandidateAccountId, modelGroupCandidateKey, type ModelGroupCandidate, type ModelGroupsConfig } from '../../../shared/modelGroups';

const mocks = vi.hoisted(() => ({
  file: '',
  providers: new Map<string, string | null>(),
  row: null as Record<string, unknown> | null,
  backfill: vi.fn(async () => undefined),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/cindy-scheduler-test' } }));
vi.mock('electron-store', () => ({ default: class {
  get(): unknown { return undefined; }
  set(): void {}
  delete(): void {}
} }));
vi.mock('original-fs', async () => {
  const actual = await import('node:fs');
  return { ...actual, default: actual };
});
vi.mock(import('../../ownerContext.js'), async importOriginal => ({
  ...await importOriginal(),
  activeDataOwnerId: () => 'fixture-owner',
  isOwnerBoundaryPending: () => false,
  ownerScopedPath: () => mocks.file,
}));
vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: (id: string) => mocks.providers.get(id) ?? null,
  hasSessionProvider: (id: string) => mocks.providers.has(id),
  setSessionProvider: (id: string, providerId: string | null) => { mocks.providers.set(id, providerId); },
  hydrateSessionProvider: vi.fn(),
}));
vi.mock('../../maker-host/session-effort-store.js', () => ({
  setSessionFastMode: vi.fn(),
  getSessionFastMode: vi.fn(() => false),
  setSessionEffort: vi.fn(),
}));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: vi.fn(async () => mocks.row && { ...mocks.row }),
  getSessionRowSnapshotStrict: vi.fn(async () => mocks.row && { ...mocks.row }),
  restoreArchivedSessionForSend: vi.fn(),
  getSessionFsSnapshot: vi.fn(async () => ({ permissionMode: 'bypassPermissions', planModeEnabled: false })),
  touchUserSendInDb: vi.fn(async () => undefined),
}));
vi.mock('../../localDb/dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: vi.fn(),
  isSessionInTurn: () => false,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));
vi.mock('../workdir-resolver', () => ({ resolveWorkingDir: vi.fn(async () => ({ ok: true, path: '/work' })) }));
vi.mock('../../task-migration/moveFence', () => ({
  readTaskMoveStateSafely: vi.fn(),
  taskMoveInputMessage: () => '',
}));
vi.mock('../runners/_shared', () => ({ backfillSessionMeta: mocks.backfill }));

import { MakerScheduleRunner, type MakerScheduleRunnerDeps, type SchedulerQueueDeps } from '../runner.desktop';
import { AcceptedCallbackDispatchCancelled } from '../../maker-ipc/acceptedCallbackRunner.js';
import { runModelGroupBeforeSend } from '../../model-groups/applyTurnRouting.js';
import {
  bindModelGroupSession, isModelGroupSessionBound, readModelGroupBindingForDispatch, readModelGroupSessionBindingRevision,
  unbindModelGroupSession,
} from '../../model-groups/sessionBindings.js';
import { createModelGroupResolver } from '../../model-groups/resolver.js';
import { createModelGroupSessionStart } from '../../model-groups/sessionStart.js';
import { evaluateModelGroupBeforeSend } from '../../model-groups/turnRouting.js';

const GROUP = 'group-smart';
const NOW = 1_800_000_000_000;
const CLAUDE: ModelGroupCandidate = { agentKind: 'cc', providerId: 'source-a', model: 'claude-first' };
const CLAUDE_OTHER_SOURCE: ModelGroupCandidate = { agentKind: 'cc', providerId: 'source-b', model: 'claude-first' };
const CLAUDE_OTHER_MODEL: ModelGroupCandidate = { agentKind: 'cc', providerId: 'source-a', model: 'claude-second' };
const CODEX: ModelGroupCandidate = { agentKind: 'codex', providerId: 'source-c', model: 'codex-second' };
const PI: ModelGroupCandidate = { agentKind: 'pi', providerId: 'source-p', model: 'pi-second' };
const REMOTE: ModelGroupCandidate = { ...CLAUDE_OTHER_SOURCE, agentDeviceId: 'device-b' };
const PLUGIN: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'plugin-model' };

type Request = Parameters<SchedulerQueueDeps['enqueuePrompt']>[0];

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-new', name: 'fixture', prompt: 'synthetic prompt', jobType: 'prompt', source: 'user',
    kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false,
    agentKind: 'claude-code', modelAgentKind: 'claude-code', model: 'saved-model', providerId: 'saved-source',
    modelGroup: GROUP, workspaceKind: 'project', workingDir: '/work', useWorktree: false,
    notify: { desktop: true, feishu: false }, status: 'active', createdAt: NOW, updatedAt: NOW,
    ...overrides,
  } as Schedule;
}

function setup(first: ModelGroupCandidate, second: ModelGroupCandidate, options: {
  firstAvailable?: () => boolean;
  secondAvailable?: () => boolean;
  autoRoute?: boolean;
  checkModelRoute?: MakerScheduleRunnerDeps['checkModelRoute'];
  admitPluginEngine?: MakerScheduleRunnerDeps['admitPluginEngine'];
  isBound?: typeof isModelGroupSessionBound;
} = {}) {
  const config: ModelGroupsConfig = {
    routes: [{ id: GROUP, name: 'Group', strategy: 'order', candidates: [{ ...first }, second],
      ...(options.autoRoute ? { parent: { id: 'auto:fixture', name: 'Auto', model: first.model } } : {}) }],
  };
  let live: Session | undefined;
  const listeners = new Set<(event: AgentEvent) => void>();
  const setModel = vi.fn(async () => undefined);
  const setEffort = vi.fn(async (_effort: string) => undefined);
  let sessionId = '';
  const committed: string[] = [];
  const notes: string[] = [];
  const resolver = createModelGroupResolver({
    config: () => config, views: async () => [], agents: () => [], harnessInstalled: async () => true,
    quotaWindows: async () => new Map(), scope: () => 'fixture-owner', now: () => NOW,
    recordDecision: (_selection, result) => {
      if (result.outcome === 'routed') committed.push(`${result.route.providerId}/${result.route.model}`);
    },
  });
  const facts = (candidate: ModelGroupCandidate, available: boolean) => ({
    available, modelName: candidate.model, sourceName: candidate.providerId, acceptsImage: true,
    contextWindow: 128_000, windows: null, effort: 'medium',
  });
  const start = (route: { agentKind: EngineKind; model: string; agentDeviceId?: string | null }) => {
    live = {
      id: sessionId, instanceId: `${route.agentKind}:${route.model}`, agentKind: route.agentKind, model: route.model,
      agentDeviceId: route.agentDeviceId ?? null, remoteHostId: null, workDir: '/work',
      stablePermissionModeState: { mode: 'bypassPermissions', generation: 0 },
      stablePlanModeState: { enabled: false, generation: 0 },
      getStatus: () => 'active', hasStartedClosing: () => false, isTurnRunning: () => false,
      manageAsyncUserQuestions: () => ({ questions: [] }),
      setModel, setEffort, setFastMode: vi.fn(async () => undefined), setVendorOptions: vi.fn(async () => undefined),
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      onStatusChange: () => () => {},
      cancelPendingSend: () => true,
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    return live;
  };
  const useRoute = (candidate: ModelGroupCandidate, effort: string | null = null) => {
    mocks.providers.set(sessionId, candidate.providerId);
    mocks.row = {
      ...mocks.row, agentKind: candidate.agentKind, model: candidate.model, providerId: candidate.providerId,
      agentDeviceId: candidate.agentDeviceId ?? null, effort, fastMode: false,
    };
    start({ ...candidate, agentKind: dbToMakerEngineKind(candidate.agentKind) });
  };
  const sessionStart = createModelGroupSessionStart({
    resolve: async () => ({
      outcome: 'routed',
      decisionId: (await resolver.pickWithRouteState({
        selection: { type: 'route', id: GROUP }, groupName: 'Group', via: [], route: config.routes[0],
        facts: [facts(first, true), facts(second, true)], needsImage: false,
      })).decisionId,
      groupName: 'Group', route: first,
      modelName: first.model, sourceName: first.providerId, why: 'order', quota: null, trace: [],
    }) as never,
    commit: id => { resolver.commit(id); },
    discardDecision: id => { resolver.discard(id); },
    bind: (id, selection, pickedKey, bindingOptions) =>
      { bindModelGroupSession(id, selection, pickedKey, NOW, bindingOptions); },
    isBound: options.isBound ?? isModelGroupSessionBound,
    bindingRevision: readModelGroupSessionBindingRevision,
    writeNote: (_id, note) => { notes.push(note.modelName.split(' · ')[0]); },
    t: key => key, locale: () => 'en-US', locationName: id => id, now: () => NOW, createToken: () => 'token',
  });
  const requests: Request[] = [];
  const maker = {
    createSession: vi.fn(),
    getSession: () => live,
    getSessionMeta: vi.fn(async () => null),
    isSessionAlive: () => false,
    closeSession: vi.fn(async () => undefined),
    closeSessionIfCurrent: vi.fn(async () => 'closed'),
    on: () => () => {},
    getCapabilities: () => ({ availableModels: [] }),
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  } as unknown as Maker;
  const notify = vi.fn(async () => undefined);
  const runner = new MakerScheduleRunner({
    maker, getDb: () => ({}) as never, notifier: { notify },
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    modelGroupStart: sessionStart,
    resolveModelSelection: async choice => choice,
    readSessionRuntimeProfile: async () => null,
    checkModelRoute: options.checkModelRoute,
    admitPluginEngine: options.admitPluginEngine ?? (async route => ({ model: route.model, effort: route.effort ?? '' })),
    applyPiModelSelectionUnderLock: vi.fn(async () => { throw new Error('unexpected Pi rewrite'); }),
    bootstrapSession: async (createOptions) => {
      const input = createOptions as typeof createOptions & { modelGroupStart?: string };
      sessionId = input.id!;
      mocks.providers.set(sessionId, input.providerId ?? null);
      mocks.row = {
        status: 'active', source: 'scheduler', agentKind: makerToDbEngineKind(input.agentKind), model: input.model,
        providerId: input.providerId ?? null, agentDeviceId: input.agentDeviceId ?? null, remoteHostId: null,
        effort: input.effort ?? null, fastMode: false, scheduledModelBaseline: null, userSendAt: null,
      };
      if (input.modelGroupStart) sessionStart.attach(sessionId, input.modelGroupStart);
      return start({ agentKind: input.agentKind, model: input.model!, agentDeviceId: input.agentDeviceId });
    },
    schedulerQueue: {
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      enqueuePrompt: async (request) => { requests.push(request); return { clientId: 'client' }; },
      removeQueuedPrompt: () => { requests.at(-1)?.onDiscarded?.(); },
      isPromptTracked: () => true,
    },
  });
  const beforeSend = () => runModelGroupBeforeSend({
    readSession: async () => mocks.row as never,
    evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      config: () => config,
      now: () => NOW,
      candidateFacts: async route => route.candidates.map(candidate => facts(candidate,
        candidate.providerId === first.providerId && candidate.model === first.model
          ? (options.firstAvailable?.() ?? false) : (options.secondAvailable?.() ?? true))),
      pickWithRouteState: input => resolver.pickWithRouteState(input),
    }, id, current, turn),
    applySameEngineRoute: async ({ model, providerId, effort }) => {
      useRoute({ ...first, model, providerId }, effort);
      return { effectiveModelId: model, effectiveProviderId: providerId };
    },
    performCrossSwitch: async ({ targetAgentKind, model, providerId, agentDeviceId, effort }) => {
      useRoute({
        agentKind: makerToDbEngineKind(targetAgentKind), model, providerId, ...(agentDeviceId ? { agentDeviceId } : {}),
      }, effort ?? null);
      return { switched: true };
    },
    commitRoutePick: id => { resolver.commit(id); },
  }, sessionId, { scheduled: true });
  const ctx = {
    runId: 'run', firedAt: NOW, signal: new AbortController().signal,
    onSessionBound: vi.fn(async () => undefined), onTurnActive: vi.fn(),
  } as unknown as FireContext;
  return {
    turnOffFirst: () => { config.routes[0].candidates[0].off = true; },
    ctx, committed, notes, setModel, setEffort, notify, beforeSend, useRoute,
    sessionId: () => sessionId,
    async fire(input = schedule(), context = ctx) {
      const outcome = runner.fire(input, context).then(value => ({ value }), (error: Error) => ({ error }));
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      requests[0].onQueuedPermissions?.({ permissionMode: 'bypassPermissions', planMode: false });
      await requests[0].onPreparing?.();
      return {
        prepareAgain: () => requests[0].onPreparing!('model-switched'),
        async accept(permissions: { recovered?: boolean } = {}) {
          let blocked = false;
          try {
            await requests[0].onAccepted({ permissionMode: 'bypassPermissions', planMode: false, ...permissions });
            sessionStart.dispatched(sessionId, 'client');
          } catch (error) {
            if (!(error instanceof AcceptedCallbackDispatchCancelled)) throw error;
            blocked = true;
          }
          for (const listener of [...listeners]) {
            listener({
              type: 'done', data: {},
              turnOrigin: { kind: 'scheduler', scheduleId: input.id, scheduleName: input.name, runId: 'run' },
            } as AgentEvent);
          }
          return { blocked, outcome: await outcome };
        },
      };
    },
  };
}

describe('new scheduled task smart-route switch before first dispatch', () => {
  beforeEach(() => {
    mocks.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-new-task-group-')), 'bindings.json');
    mocks.providers.clear();
    mocks.row = null;
    mocks.backfill.mockClear();
  });
  afterEach(() => { fs.rmSync(path.dirname(mocks.file), { recursive: true, force: true }); });

  it('dispatches on the first pick when it stays available', async () => {
    const h = setup(CLAUDE, CODEX, { firstAvailable: () => true });
    const run = await h.fire();
    expect(await h.beforeSend()).toEqual({ switched: false });
    expect(await run.accept()).toMatchObject({ blocked: false, outcome: { value: { sessionId: h.sessionId() } } });
    expect(h.ctx.onTurnActive).toHaveBeenCalledOnce();
    expect(h.committed).toEqual([`${CLAUDE.providerId}/${CLAUDE.model}`]);
    expect(h.notes).toEqual([CLAUDE.model]);
  });

  it.each([
    ['source', CLAUDE, CLAUDE_OTHER_SOURCE],
    ['model', CLAUDE, CLAUDE_OTHER_MODEL],
    ['engine', CLAUDE, CODEX],
    ['Pi', CLAUDE, PI],
    ['device', CLAUDE, REMOTE],
    ['plugin engine', CLAUDE, PLUGIN],
    ['away from a plugin engine', PLUGIN, CLAUDE],
  ] as const)('dispatches once on the bound group fallback (%s)', async (_label, first, second) => {
    const h = setup(first, second);
    const run = await h.fire();
    expect(await h.beforeSend()).toMatchObject({ switched: true });
    expect(await run.accept()).toMatchObject({ blocked: false, outcome: { value: { sessionId: h.sessionId() } } });
    expect(h.ctx.onTurnActive).toHaveBeenCalledOnce();
    expect(h.setModel).not.toHaveBeenCalled();
    expect(mocks.providers.get(h.sessionId())).toBe(second.providerId);
    expect(h.committed).toEqual([]);
    expect(h.notes).toEqual([]);
    if (second.agentKind !== 'acp') expect(h.setEffort).toHaveBeenLastCalledWith('medium');
  });

  it('accepts a group fallback applied before the queued input is prepared again', async () => {
    const h = setup(CLAUDE, PI);
    const run = await h.fire();
    await h.beforeSend();
    await run.prepareAgain();
    expect(await run.accept()).toMatchObject({ blocked: false, outcome: { value: { sessionId: h.sessionId() } } });
  });

  it.each([
    ['source', CLAUDE_OTHER_SOURCE], ['model', CLAUDE_OTHER_MODEL], ['engine', CODEX], ['device', REMOTE],
  ] as const)('rejects a route the binding did not select (%s)', async (_label, target) => {
    const h = setup(CLAUDE, PI);
    const run = await h.fire();
    h.useRoute(target);
    expect(await run.accept()).toMatchObject({ blocked: true, outcome: { error: { message: expect.stringContaining('route changed') } } });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it.each(['unbound', 'other group', 'no group'] as const)('rejects a switched route when the task is %s', async (state) => {
    const h = setup(CLAUDE, CODEX);
    const run = await h.fire(state === 'no group' ? schedule({ modelGroup: undefined, model: CLAUDE.model, providerId: CLAUDE.providerId }) : schedule());
    if (state === 'no group') {
      expect(await h.beforeSend()).toEqual({ switched: false });
      h.useRoute(CODEX);
    } else {
      await h.beforeSend();
      const key = (await readModelGroupBindingForDispatch(h.sessionId()))!.pickedKey;
      if (state === 'unbound') unbindModelGroupSession(h.sessionId());
      else bindModelGroupSession(h.sessionId(), { type: 'route', id: 'another-group' }, key);
    }
    expect(await run.accept()).toMatchObject({ blocked: true, outcome: { error: expect.any(Error) } });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });

  const changeBinding = async (id: string, state: 'unbound' | 'other group' | 'other owner' | 'other account') => {
    const { selection, pickedKey, at } = (await readModelGroupBindingForDispatch(id))!;
    if (state === 'unbound') unbindModelGroupSession(id);
    else if (state === 'other group') bindModelGroupSession(id, { type: 'route', id: 'another-group' }, pickedKey);
    else if (state === 'other owner') mocks.file = path.join(path.dirname(mocks.file), 'other-owner.json');
    else {
      expect(pickedKey).toBe(modelGroupCandidateKey(CLAUDE));
      bindModelGroupSession(id, selection, modelGroupCandidateKey({ ...CLAUDE, accountId: 'other' }), at);
    }
  };

  it.each([
    ['unbound', false], ['other group', false], ['other owner', false],
    ['unbound', true], ['other group', true], ['other owner', true],
  ] as const)('rejects a prepared switch whose binding then changed (%s, recovered: %s)', async (state, recovered) => {
    const h = setup(CLAUDE, CODEX);
    const run = await h.fire();
    await h.beforeSend();
    await run.prepareAgain();
    await changeBinding(h.sessionId(), state);
    expect(await run.accept({ recovered })).toMatchObject({
      blocked: true, outcome: { error: { message: expect.stringContaining('route changed') } },
    });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
    expect(h.committed).toEqual([]);
    expect(h.notes).toEqual([]);
  });

  it.each(['unbound', 'other group', 'other owner'] as const)('rejects a prepared switch whose binding changes during acceptance (%s)', async (state) => {
    const h = setup(CLAUDE, CODEX);
    let accepting = false;
    const run = await h.fire(schedule(), { ...h.ctx, confirmDispatch: async () => {
      if (accepting && h.setEffort.mock.calls.length > 0) await changeBinding(h.sessionId(), state).catch(() => undefined);
      return true;
    } } as FireContext);
    await h.beforeSend();
    await run.prepareAgain();
    h.setEffort.mockClear();
    accepting = true;
    expect(await run.accept()).toMatchObject({ blocked: true, outcome: { error: expect.any(Error) } });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it('dispatches a prepared switch that moved on inside its group before a recovered accept', async () => {
    const h = setup(CLAUDE, CODEX);
    const run = await h.fire();
    await h.beforeSend();
    await run.prepareAgain();
    h.useRoute(PI);
    bindModelGroupSession(h.sessionId(), { type: 'route', id: GROUP }, modelGroupCandidateKey(PI));
    expect(await run.accept({ recovered: true })).toMatchObject({ blocked: false });
    expect(h.committed).toEqual([]);
    expect(h.notes).toEqual([]);
  });

  it.each(['unbound', 'other group', 'other owner', 'other account'] as const)('settles no first pick once its binding changed on the same route (%s)', async (state) => {
    const h = setup(CLAUDE, CODEX, { firstAvailable: () => true });
    const run = await h.fire();
    await changeBinding(h.sessionId(), state);
    if (state === 'other account') {
      const changed = (await readModelGroupBindingForDispatch(h.sessionId()))!;
      expect(modelGroupCandidateAccountId(changed.pickedKey)).toBe('other');
      expect(isModelGroupSessionBound(h.sessionId(), GROUP, CLAUDE)).toBe(true);
    }
    expect(await run.accept()).toMatchObject({ blocked: false });
    expect(h.committed).toEqual([]);
    expect(h.notes).toEqual([]);
  });

  it('counts only the replacement pick when the first source was turned off', async () => {
    const h = setup(CLAUDE, CODEX, { firstAvailable: () => true, autoRoute: true });
    const run = await h.fire();
    h.turnOffFirst();
    expect(await h.beforeSend()).toMatchObject({ switched: true, decision: { cause: 'source-disabled' } });
    expect(await run.accept()).toMatchObject({ blocked: false });
    expect(h.committed).toEqual([`${CODEX.providerId}/${CODEX.model}`]);
    expect(h.notes).toEqual([]);
  });

  it('does not revive the first pick when routing returns to it', async () => {
    let firstAvailable = false;
    const h = setup(CLAUDE, CODEX, { firstAvailable: () => firstAvailable, secondAvailable: () => !firstAvailable });
    const run = await h.fire();
    await h.beforeSend();
    firstAvailable = true;
    expect(await h.beforeSend()).toMatchObject({ switched: true });
    expect(await run.accept()).toMatchObject({ blocked: false });
    expect(h.committed).toEqual([]);
    expect(h.notes).toEqual([]);
  });

  it('keeps a host-pinned run on its own computer', async () => {
    const h = setup(CLAUDE, REMOTE);
    const run = await h.fire(schedule({ primaryHostKey: 'host-a' }));
    expect(await h.beforeSend()).toMatchObject({ switched: true });
    expect(await run.accept()).toMatchObject({ blocked: true });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it('rejects a bound fallback that was disabled before dispatch', async () => {
    const h = setup(CLAUDE, CODEX, {
      checkModelRoute: async (_agent, model) => model === CODEX.model
        ? { kind: 'reject', reason: 'model-disabled' as never } : { kind: 'pass' },
    });
    const run = await h.fire();
    await h.beforeSend();
    expect(await run.accept()).toMatchObject({ blocked: true, outcome: { error: { message: expect.stringContaining('model-disabled') } } });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it('fails closed when the binding cannot be checked', async () => {
    const h = setup(CLAUDE, CODEX, { isBound: () => { throw new Error('binding unavailable'); } });
    const run = await h.fire();
    await h.beforeSend();
    expect(await run.accept()).toMatchObject({ blocked: true, outcome: { error: { message: expect.stringContaining('smart route') } } });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });

  it('does not dispatch a bound fallback after cancellation', async () => {
    const h = setup(CLAUDE, CODEX);
    const abort = new AbortController();
    const run = await h.fire(schedule(), { ...h.ctx, signal: abort.signal });
    await h.beforeSend();
    abort.abort();
    expect(await run.accept()).toMatchObject({ blocked: true, outcome: { error: expect.any(Error) } });
    expect(h.ctx.onTurnActive).not.toHaveBeenCalled();
  });
});
