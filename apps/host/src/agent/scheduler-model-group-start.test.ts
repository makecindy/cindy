import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import {
  agentInputQueueSnapshots,
  botSessionLinks,
  imBindings,
  messages,
  scheduleRuns,
  scheduleSessionLatestRuns,
  schedules,
  sessionGoals,
  sessions,
  sharedTaskEvents,
} from '../../../desktop/src/main/localDb/schema.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { runModelGroupBeforeSend } from '../../../desktop/src/main/model-groups/applyTurnRouting.ts';
import {
  bindModelGroupSession, isModelGroupSessionBound, readModelGroupBindingForDispatch, readModelGroupSessionBindingRevision,
  unbindModelGroupSession,
} from '../../../desktop/src/main/model-groups/sessionBindings.ts';
import { evaluateModelGroupBeforeSend } from '../../../desktop/src/main/model-groups/turnRouting.ts';
import { createModelGroupSessionStart, type ModelGroupStartRoute } from '../../../desktop/src/main/model-groups/sessionStart.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostScheduler } from './scheduler.ts';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';

const OWNER = 'owner-host-model-group-e2e';

function createTableFromSchema(sqlite: Database.Database, table: Parameters<typeof getTableName>[0]) {
  const columns = Object.values(getTableColumns(table))
    .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
    .join(', ');
  sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns})`);
}

async function setupHarness(t: test.TestContext, options: {
  caseName: string;
  agentDeviceId: string | null;
  model: string;
  decisionId: string;
  withModelGroup?: boolean;
  failCreateOnce?: boolean;
  retryableCreateFailure?: boolean;
  failDispatch?: boolean;
  switchOwnerAfterCreate?: boolean;
  deferDispatch?: boolean;
  secondaryRoute?: { model: string; decisionId: string };
  switchBeforeSend?: 'bound' | 'unbound';
}) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-mg-e2e-'));
  const workDir = path.join(profileDir, 'workspace');
  await fs.mkdir(workDir, { recursive: true });
  const sqlite = new Database(path.join(profileDir, 'e2e.db'));
  for (const table of [
    sessions, sessionGoals, sharedTaskEvents, agentInputQueueSnapshots,
    imBindings, botSessionLinks, messages, schedules, scheduleRuns, scheduleSessionLatestRuns,
  ]) {
    createTableFromSchema(sqlite, table);
  }
  const db = drizzle(sqlite);

  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  const dbClient = {
    sqlite,
    drizzle: db,
    query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).get(...params),
    run: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).run(...params),
    exec: async (sql: string) => { sqlite.exec(sql); },
    async tx(name: string, args: { sessionId: string; status: string; unusedOnly?: boolean }) {
      assert.equal(name, 'sessions.setTerminalStatus');
      assert.equal(args.status, 'deleted');
      assert.equal(args.unusedOnly, true);
      sqlite.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(args.status, args.sessionId);
      return { archivedAt: null };
    },
  };
  setCurrentDbClient(dbClient as never, OWNER);

  const committed: string[] = [];
  const bound: Array<{ sessionId: string; groupId: string; pickedKey: string }> = [];
  const notes: Array<{ sessionId: string; clientId: string; anchorClientId: string; modelName: string }> = [];
  const attachedCalls: Array<{ sessionId: string; token: string; fallbackRoute?: ModelGroupStartRoute }> = [];
  const dispatchedCalls: Array<{ sessionId: string; clientId: string }> = [];
  const persisted: Array<{ sessionId: string; clientId?: string; role: string; agentMeta?: unknown }> = [];
  const createSessionCalls: Array<Record<string, unknown>> = [];
  const admittedLocalRoutes: string[] = [];
  const switches: boolean[] = [];
  let tokenSeq = 0;
  let createAttempts = 0;
  let sendAttempts = 0;

  let resolveSeq = 0;
  const sessionStart = createModelGroupSessionStart({
    resolve: async () => {
      const idx = resolveSeq++;
      const picked = idx > 0 && options.secondaryRoute
        ? options.secondaryRoute
        : { model: options.model, decisionId: options.decisionId };
      return {
        outcome: 'routed',
        decisionId: picked.decisionId,
        groupName: 'Smart Group',
        route: {
          agentKind: 'cc',
          providerId: 'xd',
          model: picked.model,
          ...(options.agentDeviceId ? { agentDeviceId: options.agentDeviceId } : {}),
        },
        modelName: picked.model,
        sourceName: 'XD',
        why: 'headroom',
        quota: null,
        trace: [],
      };
    },
    commit: decisionId => { committed.push(decisionId); },
    bind: (sessionId, selection, pickedKey) => {
      bound.push({ sessionId, groupId: selection.id, pickedKey });
      bindModelGroupSession(sessionId, selection, pickedKey);
    },
    isBound: isModelGroupSessionBound,
    bindingRevision: readModelGroupSessionBindingRevision,
    readBoundAccount: () => undefined,
    sourceNameFor: () => undefined,
    writeNote: (sessionId, note, meta) => {
      notes.push({
        sessionId,
        clientId: meta.clientId,
        anchorClientId: meta.anchorClientId,
        modelName: note.modelName,
      });
    },
    t: (key, values) => `${key}:${JSON.stringify(values ?? {})}`,
    locale: () => 'en-US',
    locationName: id => `device:${id}`,
    now: () => 1700000000000,
    createToken: () => `tok-${options.caseName}-${++tokenSeq}`,
  });

  const wrappedModelGroupStart = {
    ...sessionStart,
    attach(sessionId: string, token: string, fallbackRoute?: Parameters<typeof sessionStart.attach>[2]) {
      attachedCalls.push({ sessionId, token, fallbackRoute });
      sessionStart.attach(sessionId, token, fallbackRoute);
    },
    dispatched(sessionId: string, clientId: string) {
      dispatchedCalls.push({ sessionId, clientId });
      sessionStart.dispatched(sessionId, clientId);
    },
  };

  const baseMaker = createFakeMaker();
  const baseCreateSession = baseMaker.createSession.bind(baseMaker);
  const maker = Object.assign(baseMaker, {
    isSessionAlive: (id: string) => Boolean(baseMaker.getSession(id)),
    getCapabilities: () => ({ availableModels: [] }),
    recyclePiRuntimeIfResourcesDrifted: async () => false,
    async createSession(opts: Record<string, unknown>) {
      createAttempts += 1;
      createSessionCalls.push({ ...opts });
      if (options.failCreateOnce && createAttempts === 1) {
        throw new Error(options.retryableCreateFailure ? '429 rate limit synthetic' : 'synthetic create failure');
      }
      const session = await baseCreateSession(opts as never);
      Object.assign(session, {
        agentDeviceId: opts.agentDeviceId ?? null,
        getStatus: () => (session.closing ? 'closed' : 'active'),
        manageAsyncUserQuestions: async () => [],
      });
      const originalSend = session.send.bind(session);
      session.send = async (text: unknown, sendOpts: Record<string, unknown> = {}) => {
        sendAttempts += 1;
        if (options.failDispatch) {
          const onTurnReserved = sendOpts.onTurnReserved as ((gen: number) => void) | undefined;
          const beforeProviderStart = sendOpts.beforeProviderStart as (() => Promise<void>) | undefined;
          const onAccepted = sendOpts.onAccepted as ((signal?: AbortSignal) => Promise<void>) | undefined;
          onTurnReserved?.(++session.generation);
          await beforeProviderStart?.();
          await onAccepted?.(sendOpts.signal as AbortSignal | undefined);
          return { accepted: false, reason: 'cancelled-before-dispatch' };
        }
        const res = await originalSend(text as never, sendOpts as never);
        setImmediate(() => {
          session.emit({
            type: 'text',
            data: { text: 'ok', isFinal: true },
            agentMeta: { uuid: `reply-${sendAttempts}` },
            turnOrigin: sendOpts.origin,
            sessionInstanceId: session.instanceId,
            sessionTurnGeneration: session.generation,
          });
          session.emit({
            type: 'done',
            data: {},
            turnOrigin: sendOpts.origin,
            sessionInstanceId: session.instanceId,
            sessionTurnGeneration: session.generation,
          });
        });
        return res;
      };
      return session;
    },
  });

  const rows = new Map<string, Record<string, unknown>>();
  const queue = createInputQueue({
    getMaker: () => maker,
    supportsScheduledDeviceAgent: true,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (sessionId: string) => {
      const existing = rows.get(sessionId);
      if (existing) return existing;
      return {
        id: sessionId,
        status: 'active',
        agentKind: 'claude-code',
        model: options.model,
        workingDir: workDir,
        providerId: 'xd',
        agentDeviceId: options.agentDeviceId,
        permissionMode: 'ask',
        planModeEnabled: false,
        source: 'scheduler',
      };
    },
    persistMessage: async (sessionId: string, input: { clientId?: string; role: string; agentMeta?: unknown }) => {
      persisted.push({ sessionId, clientId: input.clientId, role: input.role, agentMeta: input.agentMeta });
    },
    readAuthorizationHistory: async (id: string) => persisted.filter(row => row.sessionId === id),
    sent: () => {},
    applyPendingAgentSwitch: async (sessionId: string) => {
      if (!options.switchBeforeSend) return;
      const next = options.secondaryRoute!;
      const candidate = { agentKind: 'cc' as const, providerId: 'xd', ...(options.agentDeviceId ? { agentDeviceId: options.agentDeviceId } : {}) };
      const result = await runModelGroupBeforeSend({
        readSession: async () => ({ ...rows.get(sessionId), agentKind: 'cc' }),
        evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
          readBinding: readModelGroupBindingForDispatch,
          config: () => ({ routes: [{
            id: 'group-smart', name: 'Smart Group', strategy: 'order',
            candidates: [{ ...candidate, model: options.model }, { ...candidate, model: next.model }],
          }] }),
          candidateFacts: async route => route.candidates.map(item => ({
            available: item.model === next.model, modelName: item.model, sourceName: 'XD', windows: null,
          })),
          now: Date.now,
        }, id, current, turn),
        applySameEngineRoute: async ({ model, providerId }) => {
          rows.set(sessionId, { ...rows.get(sessionId), model, providerId });
          sqlite.prepare('UPDATE sessions SET model = ?, provider_id = ? WHERE id = ?').run(model, providerId, sessionId);
          await maker.getSession(sessionId).setModel(model);
          return { effectiveModelId: model, effectiveProviderId: providerId };
        },
        performCrossSwitch: async () => assert.fail('unexpected engine switch'),
        commitRoutePick: () => {},
      }, sessionId, { scheduled: true });
      switches.push(result.switched);
      if (options.switchBeforeSend === 'unbound') unbindModelGroupSession(sessionId);
    },
    admitLocalRoute: async (opts: { id?: string }) => { admittedLocalRoutes.push(opts.id ?? ''); },
    onModelGroupSessionAttached: (sessionId: string, token: string) => {
      wrappedModelGroupStart.attach(sessionId, token);
    },
    onModelGroupDispatched: (sessionId: string, clientId: string) => {
      wrappedModelGroupStart.dispatched(sessionId, clientId);
    },
    hub: { publish() {} },
  });

  const workingDirectory = createHostWorkingDirectory({
    stat: async () => ({ isDirectory: () => true }),
    readBoundWorkingDir: async () => [workDir],
    listActiveSessions: () => [],
    isProfileHeld: () => false,
    restoreManagedWorktree: async () => assert.fail('unexpected worktree restore'),
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });

  const fakeProvider = {
    id: 'xd',
    name: 'XD',
    source: 'official',
    status: 'connected',
    connected: true,
    agents: ['claude-code'],
    routing: { 'claude-code': { disabled: false } },
    models: {
      'claude-code': [
        { id: options.model, name: options.model, mode: 'chat', availability: 'available', efforts: [] },
        ...(options.secondaryRoute
          ? [{ id: options.secondaryRoute.model, name: options.secondaryRoute.model, mode: 'chat', availability: 'available', efforts: [] }]
          : []),
      ],
    },
    apiKey: '',
    endpoints: {},
    supportedModels: {},
  };

  let createdSessionId = '';
  let ownerSwitched = false;
  const queuedClientIds: string[] = [];
  const hostScheduler = createHostScheduler({
    profileHold: () => null,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
    agentLocation: {
      locations: async () => [{ deviceId: 'remote-dev-1', name: 'Remote Device', online: true }],
      readProvider: async () => fakeProvider,
      readRuntimeCatalog: async () => ({ providers: [fakeProvider], models: { 'claude-code': fakeProvider.models['claude-code'] } }),
      checkDirectory: async () => ({ exists: true, isDirectory: true }),
    } as never,
    listProviders: async () => [fakeProvider as never],
    agents: () => ['claude-code'],
    async bootstrapSession(opts, signal, assertOwner) {
      const checkOwner = () => {
        signal?.throwIfAborted();
        assertOwner?.();
        if (ownerSwitched) throw new Error('Host account changed');
      };
      checkOwner();
      if (!opts.agentDeviceId) {
        admittedLocalRoutes.push(opts.id ?? '');
      }
      const session = await maker.createSession({ ...(opts as unknown as Record<string, unknown>) });
      if (options.switchOwnerAfterCreate) {
        ownerSwitched = true;
      }
      checkOwner();
      createdSessionId = session.id;
      const now = Date.now();
      sqlite.prepare(
        `INSERT OR REPLACE INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source, provider_id, agent_device_id, permission_mode, plan_mode_enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        session.id,
        opts.title ?? 'e2e',
        'claude',
        opts.model,
        opts.workingDir,
        'dialogue',
        'active',
        'scheduler',
        opts.providerId ?? 'xd',
        opts.agentDeviceId ?? null,
        opts.permissionMode ?? 'ask',
        opts.planMode ? 1 : 0,
        now,
        now,
      );
      rows.set(session.id, {
        id: session.id,
        status: 'active',
        agentKind: 'claude-code',
        model: opts.model,
        workingDir: opts.workingDir,
        providerId: opts.providerId ?? 'xd',
        agentDeviceId: opts.agentDeviceId ?? null,
        permissionMode: opts.permissionMode ?? 'ask',
        planModeEnabled: Boolean(opts.planMode),
        source: 'scheduler',
      });
      return session as never;
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {
      error: (...args: unknown[]) => console.error('[LOG-ERR]', ...args),
      warn: (...args: unknown[]) => console.error('[LOG-WARN]', ...args),
      info() {},
      debug() {},
    },
    quietArchive: {
      getLiveSession: () => undefined,
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => {
      const sq = queue.schedulerQueue();
      return {
        ...sq,
        enqueuePrompt: async (req) => {
          if (options.deferDispatch) {
            setImmediate(() => { req.onDiscarded?.(); });
            return { retry: true as const };
          }
          const res = await sq.enqueuePrompt(req);
          if ('clientId' in res && res.clientId) queuedClientIds.push(res.clientId);
          return res;
        },
      };
    },
    modelGroupStart: wrappedModelGroupStart,
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected worktree readiness'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async (sessionId, body) => {
      persisted.push({ sessionId, ...(body as { clientId?: string; role: string; agentMeta?: unknown }) });
      return {} as never;
    },
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: session => { if (session) queue.wireHostSession(session); },
    isSessionInTurn: queue.isTurnRunning,
    noteSilentStopUserSend: queue.noteSilentStopUserSend,
    onSilentStopSettled: queue.onSilentStopSettled,
    agentHandoffPending: { peek: async () => null, consume: () => {} },
  });

  await hostScheduler.start({ maker: maker as never, getDb: () => db as never });
  t.after(async () => {
    await hostScheduler.stop();
    await queue.dispose();
    clearCurrentDbClient();
    sqlite.close();
    await fs.rm(profileDir, { recursive: true, force: true });
  });

  const engine = hostScheduler.mcp.getScheduler();
  const created = await engine.create({
    name: `mg-${options.caseName}`,
    prompt: 'synthetic run',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    agentKind: 'claude-code',
    providerId: 'xd',
    model: options.model,
    ...(options.withModelGroup === false ? {} : { modelGroup: 'group-smart' }),
    workingDir: workDir,
    workspaceKind: 'dialogue',
    useWorktree: false,
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);

  const fire = await engine.runNow(created.id);
  const runs = await engine.listRuns(created.id);
  const run = runs.find(entry => entry.id === fire.runId);
  return {
    run,
    createdSessionId,
    queuedClientIds,
    createSessionCalls,
    admittedLocalRoutes,
    attachedCalls,
    dispatchedCalls,
    committed,
    switches,
    bound,
    notes,
    persisted,
    getSendAttempts: () => sendAttempts,
    dispatched: wrappedModelGroupStart.dispatched,
  };
}

test('Host scheduler new-task remote-only smart routing attaches, commits once, and persists aligned route note', async t => {
  const res = await setupHarness(t, {
    caseName: 'remote',
    agentDeviceId: 'remote-dev-1',
    model: 'claude-remote',
    decisionId: 'dec-remote-1',
  });
  assert.equal(res.createSessionCalls.length, 1);
  assert.equal(res.createSessionCalls[0].agentDeviceId, 'remote-dev-1');
  assert.equal('modelGroupStart' in res.createSessionCalls[0], false);
  assert.equal(res.attachedCalls.length, 1);
  assert.equal(res.attachedCalls[0].sessionId, res.createdSessionId);
  assert.equal(res.dispatchedCalls.length, 1);
  assert.equal(res.dispatchedCalls[0].sessionId, res.createdSessionId);
  assert.equal(res.dispatchedCalls[0].clientId, res.queuedClientIds[0]);
  assert.deepEqual(res.committed, ['dec-remote-1']);
  assert.equal(res.bound.length, 1);
  assert.equal(res.notes.length, 1);
  assert.equal(res.notes[0].clientId, `model-group-route:${res.createdSessionId}:dec-remote-1`);
  assert.ok(res.queuedClientIds[0]);
  assert.equal(res.notes[0].anchorClientId, res.queuedClientIds[0]);
  assert.ok(res.persisted.some(row => row.role === 'user' && row.sessionId === res.createdSessionId
    && row.clientId === res.notes[0].anchorClientId));
  res.dispatched(res.createdSessionId, 'duplicate-client');
  assert.deepEqual(res.committed, ['dec-remote-1']);
  assert.equal(res.notes.length, 1);
});

test('Host scheduler new-task local-source smart routing matches remote-only route note persistence', async t => {
  const res = await setupHarness(t, {
    caseName: 'local',
    agentDeviceId: null,
    model: 'claude-local',
    decisionId: 'dec-local-1',
  });
  assert.equal(res.createSessionCalls.length, 1);
  assert.equal(res.createSessionCalls[0].agentDeviceId, undefined);
  assert.equal('modelGroupStart' in res.createSessionCalls[0], false);
  assert.equal(res.attachedCalls.length, 1);
  assert.equal(res.dispatchedCalls.length, 1);
  assert.equal(res.dispatchedCalls[0].clientId, res.queuedClientIds[0]);
  assert.deepEqual(res.committed, ['dec-local-1']);
  assert.equal(res.bound.length, 1);
  assert.equal(res.notes.length, 1);
  assert.equal(res.notes[0].clientId, `model-group-route:${res.createdSessionId}:dec-local-1`);
  assert.ok(res.queuedClientIds[0]);
  assert.equal(res.notes[0].anchorClientId, res.queuedClientIds[0]);
  assert.ok(res.persisted.some(row => row.role === 'user' && row.sessionId === res.createdSessionId
    && row.clientId === res.notes[0].anchorClientId));
});

test('Host scheduler does not attach or commit when createSession fails, and does not replay on dispatch failure', async t => {
  const createFailed = await setupHarness(t, {
    caseName: 'create-fail',
    agentDeviceId: 'remote-dev-1',
    model: 'claude-remote',
    decisionId: 'dec-create-fail',
    failCreateOnce: true,
  });
  assert.equal(createFailed.run?.status, 'failed');
  assert.equal(createFailed.attachedCalls.length, 0);
  assert.deepEqual(createFailed.committed, []);
  assert.equal(createFailed.notes.length, 0);

  const dispatchFailed = await setupHarness(t, {
    caseName: 'dispatch-fail',
    agentDeviceId: 'remote-dev-1',
    model: 'claude-remote',
    decisionId: 'dec-dispatch-fail',
    failDispatch: true,
  });
  assert.equal(dispatchFailed.getSendAttempts(), 1);
  assert.equal(dispatchFailed.attachedCalls.length, 1);
  assert.deepEqual(dispatchFailed.committed, []);
  assert.equal(dispatchFailed.notes.length, 0);
});

test('Host scheduler does not commit before dispatch, skips attach after owner switch, and leaves non-group creates unchanged', async t => {
  const deferred = await setupHarness(t, {
    caseName: 'deferred',
    agentDeviceId: 'remote-dev-1',
    model: 'claude-remote',
    decisionId: 'dec-deferred',
    deferDispatch: true,
  });
  assert.equal(deferred.attachedCalls.length, 1);
  assert.deepEqual(deferred.committed, []);
  assert.equal(deferred.notes.length, 0);

  const switched = await setupHarness(t, {
    caseName: 'owner-switch',
    agentDeviceId: 'remote-dev-1',
    model: 'claude-remote',
    decisionId: 'dec-switch',
    switchOwnerAfterCreate: true,
  });
  assert.equal(switched.run?.status, 'failed');
  assert.equal(switched.attachedCalls.length, 0);
  assert.deepEqual(switched.committed, []);
  assert.equal(switched.notes.length, 0);

  const plain = await setupHarness(t, {
    caseName: 'plain',
    agentDeviceId: null,
    model: 'claude-local',
    decisionId: 'dec-plain',
    withModelGroup: false,
  });
  assert.equal(plain.createSessionCalls.length, 1);
  assert.equal('modelGroupStart' in plain.createSessionCalls[0], false);
  assert.equal(plain.attachedCalls.length, 0);
  assert.deepEqual(plain.committed, []);
  assert.equal(plain.notes.length, 0);
});

test('Host scheduler retries createSession failure with next candidate and attaches only once after success', async t => {
  const res = await setupHarness(t, {
    caseName: 'retry',
    agentDeviceId: 'remote-dev-1',
    model: 'claude-remote-1',
    decisionId: 'dec-retry-1',
    failCreateOnce: true,
    retryableCreateFailure: true,
    secondaryRoute: { model: 'claude-remote-2', decisionId: 'dec-retry-2' },
  });
  assert.equal(res.createSessionCalls.length, 2);
  assert.equal('modelGroupStart' in res.createSessionCalls[0], false);
  assert.equal('modelGroupStart' in res.createSessionCalls[1], false);
  assert.equal(res.attachedCalls.length, 1);
  assert.equal(res.attachedCalls[0].sessionId, res.createdSessionId);
  assert.equal(res.attachedCalls[0].fallbackRoute?.agentKind, 'cc');
  assert.equal(res.attachedCalls[0].fallbackRoute?.model, 'claude-remote-2');
  assert.equal(res.attachedCalls[0].fallbackRoute?.agentDeviceId, 'remote-dev-1');
  assert.deepEqual(res.committed, ['dec-retry-2']);
  assert.equal(res.notes.length, 1);
  assert.equal(res.notes[0].clientId, `model-group-route:${res.createdSessionId}:dec-retry-2`);
  assert.ok(res.queuedClientIds[0]);
  assert.equal(res.notes[0].anchorClientId, res.queuedClientIds[0]);
  assert.ok(res.persisted.some(row => row.role === 'user' && row.sessionId === res.createdSessionId
    && row.clientId === res.notes[0].anchorClientId));
});

for (const agentDeviceId of [null, 'remote-dev-1']) {
  test(`Host scheduler dispatches a new task once on its bound group fallback (${agentDeviceId ?? 'local'})`, async t => {
    const res = await setupHarness(t, {
      caseName: 'before-send-switch',
      agentDeviceId,
      model: 'claude-first',
      decisionId: 'dec-first',
      secondaryRoute: { model: 'claude-second', decisionId: 'dec-second' },
      switchBeforeSend: 'bound',
    });
    assert.deepEqual(res.switches, [true]);
    assert.equal(res.run?.status, 'success', res.run?.errorMsg);
    assert.equal(res.getSendAttempts(), 1);
    assert.equal(res.dispatchedCalls.length, 1);
    assert.deepEqual(res.committed, []);
    assert.equal(res.notes.length, 0);
  });
}

test('Host scheduler rejects a switched new task that is no longer bound to its group', async t => {
  const res = await setupHarness(t, {
    caseName: 'before-send-unbound',
    agentDeviceId: null,
    model: 'claude-first',
    decisionId: 'dec-first',
    secondaryRoute: { model: 'claude-second', decisionId: 'dec-second' },
    switchBeforeSend: 'unbound',
  });
  assert.deepEqual(res.switches, [true]);
  assert.equal(res.run?.status, 'failed');
  assert.match(res.run?.errorMsg ?? '', /route changed/);
  assert.equal(res.dispatchedCalls.length, 0);
  assert.deepEqual(res.committed, []);
});
