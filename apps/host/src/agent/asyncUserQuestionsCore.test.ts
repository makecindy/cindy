import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { AsyncUserQuestions } from '../../../../packages/maker-core/src/agents/shared/async-user-questions.ts';
import type { InteractionDecision, InteractionRequest, SendOrigin, Session } from '@cindy/maker-core';
import { ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { beginChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import {
  guestImQuestionOrigin,
  telegramQuestionAnswerOrigin,
  telegramQuestionOrigin,
} from '../../../desktop/src/main/maker-ipc/telegramQuestionReply.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAsyncQuestionController } from './asyncUserQuestionsCore.js';
import { createHostEventPersistence } from './event-persistence.js';
import { createHostToolService } from './host-tools.js';
import { createInputQueue } from './input-queue.mjs';
import { createInteractionBroker } from './interactions.mjs';

const OWNER = 'host-async-q-owner';
const SESSION_ID = 's-async-q-1';
const INSTANCE_ID = 'inst-async-q-1';

async function setupFixture(context: test.TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-async-q-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  configureUserDataDir(profile);
  configureAppDataDir(appData);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const dbPath = path.join(profile, `cindy-${OWNER}.db`);
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });

  const nowMs = Date.now();
  await db.insert(schema.sessions).values({
    id: SESSION_ID,
    title: 'Async Question Task',
    agentKind: 'claude-code',
    workingDir: root,
    projectDir: root,
    status: 'active',
    source: 'desktop',
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  const events: Array<Record<string, unknown>> = [];
  const hub = { publish: (event: Record<string, unknown>) => events.push(event) };
  const broker = createInteractionBroker({ hub });
  t.after(() => broker.dispose());

  const persistMessage = async (sessionId: string, body: {
    clientId: string;
    role: string;
    content: unknown;
    toolUseId?: string;
    agentMeta?: unknown;
    agentKind?: string | null;
    createdAt?: number;
  }) => {
    const id = body.clientId;
    sqlite.prepare(
      'INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      body.clientId,
      sessionId,
      body.role,
      JSON.stringify(body.content),
      body.toolUseId ?? null,
      body.agentMeta ? JSON.stringify(body.agentMeta) : null,
      body.agentKind ?? null,
      body.createdAt ?? Date.now(),
    );
    return {
      id,
      clientId: body.clientId,
      sessionId,
      role: body.role as never,
      content: body.content,
      toolUseId: body.toolUseId ?? null,
      agentMeta: (body.agentMeta as never) ?? null,
      createdAt: new Date(body.createdAt ?? Date.now()).toISOString(),
    };
  };

  const state = {
    current: true,
    boundary: false,
    held: false,
    paused: false,
    queuePaused: false,
    turnRunning: false,
    steerReturns: true,
    enqueueError: null as Error | null,
    remoteHostId: null as string | null,
    currentOrigin: null as SendOrigin | null,
    currentTurnOrigin: null as SendOrigin | null,
    onAfterEnqueue: null as (() => void) | null,
  };

  const history = createHostEventPersistence({
    getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => state.current,
    persistMessage,
    publish: event => events.push(event as Record<string, unknown>),
    onPersistenceError: error => { throw error; },
  });

  const steered: Array<Record<string, unknown>> = [];
  const enqueued: Array<Record<string, unknown>> = [];
  const resumed: string[] = [];
  const ingestedBuffers: Array<{ mimeType: string; size: number }> = [];
  let interactionListener: ((req: InteractionRequest) => Promise<InteractionDecision>) | null = null;
  let answerDispatcher: Parameters<Session['setAsyncQuestionAnswerDispatcher']>[0] | null = null;

  const asyncQuestionsEngine = new AsyncUserQuestions({
    currentOrigin: () => state.currentOrigin,
    isActive: () => true,
    isLateAnswer: () => false,
    resolve: request => {
      if (!interactionListener) throw new Error('no interaction listener');
      return interactionListener(request);
    },
    deliver: async (text, signal, requestId, displayText, origin, _autoReviewText, attachments) => {
      if (!answerDispatcher) throw new Error('no answer dispatcher');
      await answerDispatcher(text, signal, requestId, displayText, origin, attachments);
    },
    dismiss: (requestId, reason, withdrawalReason) => {
      const cleared = broker.clearPending(requestId, SESSION_ID);
      if (cleared) {
        const decision = {
          kind: 'ask_user_question' as const,
          answers: {},
          dismissed: true,
          ...(withdrawalReason ? { withdrawalReason } : {}),
        };
        history.onInteractionResolved(SESSION_ID, cleared.persistId, 'ask_user_question', cleared.request, decision);
        hub.publish({ type: 'interaction_dismissed', sessionId: SESSION_ID, requestId, reason, decision });
        cleared.resolve(decision);
      }
    },
    reportError: () => {},
  });

  const session = {
    id: SESSION_ID,
    instanceId: INSTANCE_ID,
    agentKind: 'claude-code',
    get remoteHostId() { return state.remoteHostId; },
    isTurnRunning: () => state.turnRunning,
    getCurrentTurnOrigin: () => state.currentTurnOrigin ?? undefined,
    getTurnGeneration: () => 1,
    abort: async () => {},
    onEvent: () => () => {},
    setInteractionListener(fn: ((req: InteractionRequest) => Promise<InteractionDecision>) | null) {
      interactionListener = fn;
    },
    setAsyncQuestionAnswerDispatcher(fn: Parameters<Session['setAsyncQuestionAnswerDispatcher']>[0]) {
      answerDispatcher = fn;
    },
    askUserQuestionAsync(questions: Parameters<Session['askUserQuestionAsync']>[0]) {
      return asyncQuestionsEngine.ask(questions, 1);
    },
    submitAsyncQuestionAnswer(requestId: string, decision: InteractionDecision) {
      return asyncQuestionsEngine.submit(requestId, decision);
    },
    manageAsyncUserQuestions(input: Parameters<Session['manageAsyncUserQuestions']>[0]) {
      return input.action === 'list'
        ? { questions: asyncQuestionsEngine.list() }
        : { results: asyncQuestionsEngine.withdraw(input.request_ids, input.reason) };
    },
  } as unknown as Session;

  const controller = createHostAsyncQuestionController({
    isCurrent: () => state.current,
    isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held,
    getSession: id => (id === SESSION_ID ? session : undefined),
    isExecutionPaused: () => state.paused,
    isPausedForUncertainDelivery: () => false,
    getProjection: () => ({ queuePaused: state.queuePaused }),
    steer: async (id, item, control) => {
      await control.beforeMutation();
      steered.push({ id, ...item });
      return state.steerReturns;
    },
    enqueue: async (id, item) => {
      if (state.enqueueError) throw state.enqueueError;
      enqueued.push({ id, ...item });
      state.onAfterEnqueue?.();
    },
    resume: async id => { resumed.push(id); },
    getPending: requestId => broker.getPending(requestId),
    settleInteraction: (sessionId, requestId, decision, replyClientId) =>
      broker.respond(sessionId, requestId, decision, { replyClientId, allowPersistedAttachments: true, force: true }),
    reconcilePending: (sessionId, requestId) =>
      broker.reconcilePendingAsyncQuestionNotPending(sessionId, requestId),
    reconcileHistory: (sessionId, requestId) =>
      history.reconcileAsyncQuestionNotPending(sessionId, requestId),
    attachments: {
      ingestChatImageBuffer: async ({ buffer, mimeType }) => {
        ingestedBuffers.push({ mimeType, size: buffer.byteLength });
        return { url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' };
      },
      ingestChatImageFromPath: async () => ({ url: 'cindy-media://blobs/' + 'b'.repeat(64) + '.png' }),
    },
  });

  broker.attach(session, SESSION_ID, {
    history,
    isCurrent: () => state.current,
    isPaused: () => state.paused,
  });
  controller.bindSession(session);

  const toolService = createHostToolService({
    profileDir: profile,
    ownerId: OWNER,
    owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    current: () => state.current,
    profileHold: () => (state.held
      ? { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' }
      : null),
    getGhost: () => null,
    getSession: id => (id === SESSION_ID ? session : undefined),
    confirmations: createHostConfirmations({ current: () => state.current }),
    taskActions: { input: () => ({ key: 'input', ownerInput: true, boundary: 'input' }) },
    asyncQuestions: controller.tools,
    t: k => k,
  });
  t.after(() => toolService.close());

  const helperProvider = toolService.providers.find(p => p.name === 'cindy_helper');
  assert.ok(helperProvider?.toClaudeSdkConfig);
  const sdkConfig = helperProvider.toClaudeSdkConfig({
    sessionId: SESSION_ID,
    sessionInstanceId: INSTANCE_ID,
    agentKind: 'claude-code',
    workingDir: root,
    getSessionContext: () => ({
      sessionId: SESSION_ID,
      sessionInstanceId: INSTANCE_ID,
      agentKind: 'claude-code',
      workingDir: root,
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    }),
  });
  const sdkServer = (sdkConfig as { instance: { connect(t: unknown): Promise<void>; close(): Promise<void> } }).instance;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
  await sdkServer.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  t.after(async () => {
    await mcpClient.close();
    await sdkServer.close();
  });

  const listTools = async () => (await mcpClient.listTools()).tools.map(tool => tool.name);
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await mcpClient.callTool({ name, arguments: args });
    const content = res.content as Array<{ type: string; text?: string }>;
    const raw = content.find(item => item.type === 'text')?.text ?? '';
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`Non-JSON MCP response for ${name}: ${raw}`);
    }
  };

  const readAskRows = (handle: Database.Database = sqlite) =>
    handle.prepare("SELECT client_id, content, agent_meta FROM messages WHERE session_id = ? AND role = 'ask_user' ORDER BY created_at ASC")
      .all(SESSION_ID) as Array<{ client_id: string; content: string; agent_meta: string | null }>;

  return {
    dbPath, sqlite, state, events, broker, history, controller, steered, enqueued, resumed,
    ingestedBuffers, listTools, callTool, readAskRows, session,
  };
}

test('ask_user_question_async displays card, survives reconnect, answers into queue, and persists across restart', async context => {
  const f = await setupFixture(context);
  const toolNames = await f.listTools();
  assert.ok(toolNames.includes('ask_user_question_async'), `missing ask_user_question_async in ${toolNames.join(',')}`);
  assert.ok(toolNames.includes('manage_user_questions'), `missing manage_user_questions in ${toolNames.join(',')}`);
  const asked = await f.callTool('ask_user_question_async', {
    questions: [{
      question: '部署到哪个环境？',
      options: [{ label: 'Staging' }, { label: 'Production' }],
    }],
  });
  assert.equal(asked.ok, true, JSON.stringify(asked));
  assert.equal(asked.pending_count, 1);
  const requestId = asked.questions[0].request_id as string;
  await f.history.drain();

  const pendingOnReconnect = f.broker.pending(SESSION_ID);
  assert.equal(pendingOnReconnect.length, 1);
  assert.equal(pendingOnReconnect[0].requestId, requestId);
  assert.equal(pendingOnReconnect[0].request.delivery, 'async');

  const listed = await f.callTool('manage_user_questions', { action: 'list' });
  assert.equal(listed.ok, true);
  assert.equal(listed.questions.length, 1);
  assert.equal(listed.questions[0].request_id, requestId);

  const pendingRow = f.readAskRows()[0];
  assert.ok(pendingRow);
  const pendingContent = JSON.parse(pendingRow.content);
  assert.equal(pendingContent.status, 'pending');
  assert.equal(pendingContent.delivery, 'async');

  const response = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId,
    decision: { kind: 'ask_user_question', answers: { '部署到哪个环境？': 'Staging' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(response, { accepted: true });
  await f.history.drain();

  assert.equal(f.enqueued.length, 1);
  const replyClientId = f.enqueued[0].clientId as string;
  assert.ok(replyClientId.startsWith(`${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}${requestId}:`));
  assert.equal(f.broker.pending(SESSION_ID).length, 0);

  const reopened = new Database(f.dbPath, { readonly: true });
  try {
    const persisted = f.readAskRows(reopened);
    assert.equal(persisted.length, 1);
    const content = JSON.parse(persisted[0].content);
    const agentMeta = JSON.parse(persisted[0].agent_meta ?? '{}');
    assert.equal(content.status, 'answered');
    assert.equal(content.delivery, 'async');
    assert.deepEqual(content.answers, { '部署到哪个环境？': 'Staging' });
    assert.equal(agentMeta.autoReviewUserText?.replyClientId, replyClientId);
  } finally {
    reopened.close();
  }
});

test('answering steers active turn, keeps card pending on pause or delivery error, and retries cleanly', async context => {
  const f = await setupFixture(context);
  const asked = await f.callTool('ask_user_question_async', {
    questions: [{
      question: '需要顺手跑回归吗？',
      options: [{ label: '是' }, { label: '否' }],
    }],
  });
  const requestId = asked.questions[0].request_id as string;
  await f.history.drain();

  f.state.paused = true;
  const pausedRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId,
    decision: { kind: 'ask_user_question', answers: { '需要顺手跑回归吗？': '是' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(pausedRes, { accepted: false });
  assert.equal(f.broker.pending(SESSION_ID).length, 1);

  f.state.paused = false;
  f.state.enqueueError = new Error('transient queue failure');
  const failedRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId,
    decision: { kind: 'ask_user_question', answers: { '需要顺手跑回归吗？': '是' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(failedRes, { accepted: false });
  assert.equal(f.broker.pending(SESSION_ID).length, 1);

  f.state.enqueueError = null;
  f.state.turnRunning = true;
  const steeredRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId,
    decision: { kind: 'ask_user_question', answers: { '需要顺手跑回归吗？': '是' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(steeredRes, { accepted: true });
  assert.equal(f.steered.length, 1);
  assert.equal(f.enqueued.length, 0);
});

test('manage_user_questions withdraws live questions and reconciles stale not_pending rows', async context => {
  const f = await setupFixture(context);
  const asked = await f.callTool('ask_user_question_async', {
    questions: [{
      question: '确认分支名？',
      options: [{ label: 'main' }, { label: 'dev' }],
    }],
  });
  const requestId = asked.questions[0].request_id as string;
  await f.history.drain();

  const withdrawn = await f.callTool('manage_user_questions', {
    action: 'withdraw',
    request_ids: [requestId],
    reason: '已从仓库确认分支名',
  });
  assert.equal(withdrawn.ok, true);
  assert.equal(withdrawn.results[0].status, 'withdrawn');
  await f.history.drain();
  assert.equal(f.broker.pending(SESSION_ID).length, 0);
  assert.equal(JSON.parse(f.readAskRows()[0].content).status, 'cancelled');

  f.sqlite.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    'stale-row-1',
    'stale-row-1',
    SESSION_ID,
    'ask_user',
    JSON.stringify({ requestId: 'async-question:stale-1', delivery: 'async', status: 'pending', answers: null }),
    Date.now(),
  );
  const reconciled = await f.callTool('manage_user_questions', {
    action: 'withdraw',
    request_ids: ['async-question:stale-1'],
    reason: '清理过期卡片',
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.results[0].status, 'not_pending');
  await f.history.drain();
  const staleAfter = f.sqlite.prepare('SELECT content FROM messages WHERE id = ?').get('stale-row-1') as { content: string };
  assert.equal(JSON.parse(staleAfter.content).status, 'cancelled');
});

test('enforces profileHold, account-switch, and attachment trust boundaries', async context => {
  const f = await setupFixture(context);

  f.state.held = true;
  const heldAsk = await f.callTool('ask_user_question_async', {
    questions: [{
      question: '锁写期间？',
      options: [{ label: 'A' }, { label: 'B' }],
    }],
  });
  assert.equal(heldAsk.ok, false);
  f.state.held = false;

  f.state.boundary = true;
  const boundaryAsk = await f.callTool('ask_user_question_async', {
    questions: [{
      question: '切号期间？',
      options: [{ label: 'A' }, { label: 'B' }],
    }],
  });
  assert.equal(boundaryAsk.ok, false);
  f.state.boundary = false;

  const asked = await f.callTool('ask_user_question_async', {
    questions: [{
      question: '附上截图？',
      options: [{ label: '已附' }, { label: '略过' }],
    }],
  });
  const requestId = asked.questions[0].request_id as string;
  await f.history.drain();

  await assert.rejects(
    f.controller.respondIfAsyncQuestion({
      sessionId: SESSION_ID,
      requestId,
      decision: { kind: 'ask_user_question', answers: {}, images: [{ url: 'cindy-media://blobs/x.png', mimeType: 'image/png' }] },
      trustedLocalRenderer: true,
      remote: false,
    }),
    error => isIpcError(error) && error.code === 'INVALID_PARAMS',
  );

  const sampleAttachment = [{
    id: 'img-1',
    name: 'shot.png',
    path: 'clipboard://shot.png',
    ext: '.png',
    size: 4,
    category: 'image',
    mimeType: 'image/png',
    base64: Buffer.from([1, 2, 3, 4]).toString('base64'),
  }];
  await assert.rejects(
    f.controller.respondIfAsyncQuestion({
      sessionId: SESSION_ID,
      requestId,
      decision: { kind: 'ask_user_question', answers: {}, attachments: sampleAttachment },
      trustedLocalRenderer: true,
      remote: true,
    }),
    error => isIpcError(error) && error.code === 'INVALID_PARAMS',
  );

  f.state.held = true;
  const heldWithAttachment = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId,
    decision: { kind: 'ask_user_question', answers: { '附上截图？': '已附' }, attachments: sampleAttachment },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(heldWithAttachment, { accepted: false });
  assert.equal(f.ingestedBuffers.length, 0);
  f.state.held = false;

  const localImageRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId,
    decision: { kind: 'ask_user_question', answers: { '附上截图？': '已附' }, attachments: sampleAttachment },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(localImageRes, { accepted: true });
  assert.equal(f.ingestedBuffers.length, 1);
  const dismissed = f.events.find(e => e.type === 'interaction_dismissed' && e.requestId === requestId) as { decision?: Record<string, unknown> } | undefined;
  assert.ok(dismissed?.decision);
  assert.equal('attachments' in dismissed.decision, false);
  assert.ok(Array.isArray(dismissed.decision.images));
});

test('async questions do not block dispatch or channel takeover, clear on session_cleared, and sync questions strip untrusted attachments', async context => {
  const f = await setupFixture(context);
  const asked = await f.callTool('ask_user_question_async', {
    questions: [
      { question: '第一题？', options: [{ label: 'A' }, { label: 'B' }] },
      { question: '第二题？', options: [{ label: 'C' }, { label: 'D' }] },
    ],
  });
  assert.equal(asked.ok, true);
  assert.equal(asked.pending_count, 2);
  await f.history.drain();

  assert.equal(f.broker.pending(SESSION_ID).length, 2);
  assert.equal(f.broker.hasPendingBlocking(SESSION_ID), false);
  assert.equal(f.broker.blockingPendingCount(), 0);
  assert.deepEqual(f.broker.takeForChannel(SESSION_ID), []);

  const firstId = asked.questions[0].request_id as string;
  const firstRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId: firstId,
    decision: { kind: 'ask_user_question', answers: { '第一题？': 'A' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(firstRes, { accepted: true });
  assert.equal(f.enqueued.length, 1);
  assert.equal((f.enqueued[0].chatMessage as { content: string }).content.includes('<send_user_message_question_reply>'), false);
  assert.equal(f.broker.pending(SESSION_ID).length, 1);

  f.broker.dismissAsyncQuestionsForSession(SESSION_ID, 'session_cleared');
  await f.history.drain();
  assert.equal(f.broker.pending(SESSION_ID).length, 0);

  let syncResolved: Record<string, unknown> | undefined;
  const syncPending = f.broker.requestHost(
    SESSION_ID,
    { kind: 'ask_user_question', requestId: 'sync-q-1', questions: [{ question: 'Sync?' }] },
    new AbortController().signal,
    { isCurrent: () => true, session: f.session },
  );
  syncPending.then(decision => { syncResolved = decision as Record<string, unknown>; });
  assert.equal(f.broker.hasPendingBlocking(SESSION_ID), true);
  assert.equal(f.broker.blockingPendingCount(), 1);
  const syncAccepted = f.broker.respond(SESSION_ID, 'sync-q-1', {
    kind: 'ask_user_question',
    answers: { 'Sync?': 'Yes' },
    images: [{ url: 'cindy-media://blobs/spoof.png', mimeType: 'image/png' }],
    attachments: [{ id: 'spoof', name: 'x.png', path: '/etc/passwd', ext: '.png', size: 1, category: 'image', mimeType: 'image/png' }],
  });
  assert.equal(syncAccepted, true);
  await syncPending;
  assert.equal(syncResolved?.images, undefined);
  assert.equal(syncResolved?.attachments, undefined);
  assert.equal(f.broker.hasPendingBlocking(SESSION_ID), false);
});

test('channel and guest question origins do not steer unrelated turns, preserve guest/origin stamps in input-queue, and settle after post-dispatch pause', async context => {
  const f = await setupFixture(context);
  const unrelatedOrigin: SendOrigin = { kind: 'user' };
  const guestOrigin = guestImQuestionOrigin();
  const ownerTgOrigin = telegramQuestionOrigin(() => {});

  f.state.currentOrigin = guestOrigin;
  const endGuestScope = beginChannelToolScope({
    sessionId: SESSION_ID,
    sessionInstanceId: INSTANCE_ID,
    scope: {
      channel: 'discord',
      botId: 'bot-guest',
      laneUserId: 'guest-user-1',
      chatId: 'group-chat-1',
      chatKind: 'group',
      requesterIsOwner: false,
      companion: false,
    },
  });
  let guestAsked: Record<string, unknown>;
  let guestListed: Record<string, unknown>;
  try {
    guestAsked = await f.callTool('ask_user_question_async', {
      questions: [{ question: '访客渠道问题？', options: [{ label: '继续' }, { label: '取消' }] }],
    });
    guestListed = await f.callTool('manage_user_questions', { action: 'list' });
  } finally {
    endGuestScope();
  }
  assert.equal(guestAsked.ok, true);
  assert.equal(guestListed.ok, true);
  assert.equal((guestListed.questions as Array<unknown>).length, 1);
  const guestReqId = (guestAsked.questions as Array<{ request_id: string }>)[0].request_id;

  const deniedSharedRes = await runDeviceLinkInvokeContext({
    controllerDeviceId: 'peer-shared-guest',
    channel: 'maker:interaction:respond',
    sharedTask: {
      isCurrent: () => true,
      authorize: () => false,
    } as never,
  }, () => f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId: guestReqId,
    decision: { kind: 'ask_user_question', answers: { '访客渠道问题？': '继续' } },
    trustedLocalRenderer: false,
    remote: true,
  }));
  assert.deepEqual(deniedSharedRes, { accepted: false });
  assert.equal(f.enqueued.length, 0);
  assert.equal(f.broker.pending(SESSION_ID).length, 1);

  f.state.turnRunning = true;
  f.state.currentTurnOrigin = unrelatedOrigin;
  const guestRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId: guestReqId,
    decision: { kind: 'ask_user_question', answers: { '访客渠道问题？': '继续' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(guestRes, { accepted: true });
  assert.equal(f.steered.length, 0);
  assert.equal(f.enqueued.length, 1);
  assert.equal(f.enqueued[0].channelGuestInput, true);
  assert.equal(f.enqueued[0].channelQuestionOrigin, guestOrigin);

  f.state.currentOrigin = ownerTgOrigin;
  const tgAsked = await f.callTool('ask_user_question_async', {
    questions: [{ question: '同轮 Telegram 问题？', options: [{ label: '好' }] }],
  });
  assert.equal(tgAsked.ok, true);
  const tgReqId = tgAsked.questions[0].request_id as string;

  f.state.currentTurnOrigin = ownerTgOrigin;
  const tgRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId: tgReqId,
    decision: { kind: 'ask_user_question', answers: { '同轮 Telegram 问题？': '好' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  assert.deepEqual(tgRes, { accepted: true });
  assert.equal(f.steered.length, 1);
  assert.equal(f.steered[0].channelQuestionOrigin, ownerTgOrigin);
  assert.equal(f.steered[0].channelGuestInput, undefined);

  f.state.turnRunning = false;
  f.state.currentOrigin = null;
  const pauseAsked = await f.callTool('ask_user_question_async', {
    questions: [{ question: '提交后立即暂停？', options: [{ label: '确认' }] }],
  });
  assert.equal(pauseAsked.ok, true);
  const pauseReqId = pauseAsked.questions[0].request_id as string;
  await f.history.drain();
  assert.equal(f.broker.pending(SESSION_ID).length, 1);

  f.state.onAfterEnqueue = () => { f.state.paused = true; };
  const pauseRes = await f.controller.respondIfAsyncQuestion({
    sessionId: SESSION_ID,
    requestId: pauseReqId,
    decision: { kind: 'ask_user_question', answers: { '提交后立即暂停？': '确认' } },
    trustedLocalRenderer: true,
    remote: false,
  });
  f.state.onAfterEnqueue = null;
  assert.deepEqual(pauseRes, { accepted: true });
  assert.equal(f.broker.pending(SESSION_ID).length, 0);
  f.state.paused = false;

  const savedSnapshots: Array<Record<string, unknown>> = [];
  const makeQueue = () => {
    const q = createInputQueue({
      isCurrent: () => true,
      getMaker: () => ({ getSession: (id: string) => (id === SESSION_ID ? f.session : undefined) }),
      interactions: f.broker,
      readSession: async () => ({
        id: SESSION_ID,
        status: 'active',
        source: 'desktop',
        agentKind: 'cc',
        model: 'claude-sonnet-4-5',
        workingDir: process.cwd(),
        effort: null,
        permissionMode: 'default',
        providerId: null,
        fastMode: null,
        planModeEnabled: false,
        sdkSessionId: null,
        remoteHostId: null,
        agentDeviceId: null,
        groupLane: null,
      }),
      loadQueueSnapshot: async () => [],
      persistQueueSnapshot: async (_id: string, items: Array<Record<string, unknown>>) => {
        savedSnapshots.push(...items);
      },
      hub: { publish: () => {} },
    });
    lifoCleanup(context).after(() => q.dispose());
    return q;
  };

  const pausedQueue = makeQueue();
  await pausedQueue.stop(SESSION_ID, { keepQueue: true, pauseQueue: true });
  await pausedQueue.enqueue(SESSION_ID, {
    clientId: `${ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX}req-q-1:deadbeef`,
    content: 'guest answer',
    persistedContent: 'guest answer',
    chatMessage: { content: 'guest answer' },
    inheritTargetPlanMode: true,
    channelQuestionOrigin: guestOrigin,
    channelGuestInput: true,
  });
  assert.equal(savedSnapshots.length >= 1, true);
  const queuedGuest = savedSnapshots[savedSnapshots.length - 1] as Record<string, unknown>;
  assert.equal(queuedGuest.channelGuestInput, true);
  assert.ok(telegramQuestionAnswerOrigin(queuedGuest as never));

  const exclusiveQueue = makeQueue();
  const asyncOnly = await f.callTool('ask_user_question_async', {
    questions: [{ question: '不阻断独占轮次？', options: [{ label: '是' }] }],
  });
  assert.equal(asyncOnly.ok, true);
  assert.equal(f.broker.pending(SESSION_ID).length, 1);
  assert.equal(f.broker.hasPendingBlocking(SESSION_ID), false);

  let goalDispatched = false;
  await exclusiveQueue.withGoalTurn(SESSION_ID, new AbortController().signal, () => {}, async () => {
    goalDispatched = true;
    return { accepted: true };
  });
  assert.equal(goalDispatched, true);

  let blockingGoalDispatched = false;
  const blockingAc = new AbortController();
  const blockingPromise = f.broker.requestHost(
    SESSION_ID,
    { kind: 'ask_user_question', requestId: 'sync-block-goal', questions: [{ question: 'Block?' }] },
    blockingAc.signal,
    { isCurrent: () => true, session: f.session },
  );
  await exclusiveQueue.withGoalTurn(SESSION_ID, new AbortController().signal, () => {}, async () => {
    blockingGoalDispatched = true;
    return { accepted: true };
  });
  assert.equal(blockingGoalDispatched, false);
  blockingAc.abort();
  await blockingPromise.catch(() => {});
});
