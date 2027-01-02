import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID, chatGroupLaneRouteKey,
  readBotGroupLiveTaskCard,
} from '@cindy/maker-shared/botGroupChat';
import { REMOTE_RESOURCE_PROTOCOL_VERSION } from '@cindy/device-link';
import { projectSessionActivity } from '@cindy/maker-shared/session-activity';
import { CONTEXT_OVERFLOW_REASON } from '@cindy/maker-core';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.ts';
import { saveAgentInputQueueSnapshot, loadAgentInputQueueSnapshotState, getPersistedInputClientIds } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { markSessionTurnStartedDurable, markSessionTurnEnded, drainSessionActiveTurnWrites } from '../../../desktop/src/main/localDb/sessionActiveTurn.ts';
import { readPersistedSessionActivityFacts } from '../../../desktop/src/main/localDb/sessionActivityFacts.ts';
import { readLatestSessionTerminal } from '../../../desktop/src/main/localDb/sessionTerminal.ts';
import { createSessionActivityReader } from '../../../desktop/src/main/maker-ipc/sessionActivityReader.ts';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.ts';
import { chatServerTaskCards, chatServerWorkspaces } from '../../../desktop/src/main/maker-ipc/chatServerWorkspaces.ts';
import { createChatExecutionCore } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { readHostDeviceName } from '../platform/machine-status.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostMessageStore } from '../message-store.ts';
import { inspectWaitingGroupSession } from './group-handoff-inspection.ts';
import { assembleNativeGroupRooms } from '../assembly/group-rooms-stage5.ts';
import { createChatMessageEdits } from '../../../desktop/src/main/maker-ipc/chatMessageEditCore.ts';
import { createHostGroupEntry } from './group-entry.ts';
import { createHostCompanionStart } from './companion-start.ts';
import { botGroupAttachmentsPath } from '../../../desktop/src/main/maker-ipc/botGroupWorkDir.ts';
import { buildReviewReadGrants, confineReadOnlyMessageContent } from '../../../../packages/maker-core/src/agents/shared/review-read-scope.ts';
import { createHostGroupChatRequest } from './group-chat-request.ts';
import { createHostServerApi } from '../server-api.ts';
import { createHostServer } from '../server.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostBotGroupOutboxRuntime } from '../ipc-bindings/maker-bot-group-outbox-runtime.ts';
import { makerBotGroupOutboxIpcBindings } from '../ipc-bindings/maker-bot-group-outbox.ts';
import { groupMessageEditFamily } from '../assembly/group-message-edit.ts';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { beginAppSessionBoundary, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { createHostGroupToolAuthority } from './group-execution-local.ts';
import { installTaskTitleWriter } from '../../../desktop/src/main/maker-ipc/createdTaskTitles.ts';
import { createHostAutoTitle } from './auto-title.ts';
import { bindHostGroupExecutionRuntime } from './group-execution-runtime.ts';
import { createHostSessionReader } from './companion-assembly.ts';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';
import { createInputQueue } from './input-queue.mjs';
import { createHostGroupTaskTool } from './group-task-tool.ts';
import { createHostSessionHandoff } from './session-handoff.ts';
import { createHostToolService } from './host-tools.ts';
import { createHostConfirmations } from '../host-confirmations.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));
const t0 = Date.parse('2026-11-30T07:00:00Z');
const ownerId = 'group-execution-fixture';
const hostId = 'test-host';
const deskId = 'test-desktop';
const client = (execution = true) => ({ protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, locale: 'en',
  primitives: [BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, ...(execution ? [BOT_GROUP_EXECUTION_PRIMITIVE] : [])] });
const context = { controllerDeviceId: 'test-controller', ownerAccountId: ownerId, sharedTask: false };
const routeActor = (session) => session?.sent.length > 0;
function done(session, result = 'Done on the cloud') {
  session.emit({ type: 'done', data: { result } });
}
async function until(predicate, label) {
  const deadline = performance.now() + 3_000;
  do {
    const value = predicate();
    if (value) return value;
    await tick();
  } while (performance.now() < deadline);
  throw new Error(`Did not observe ${label}`);
}

async function fixture(t, { legacy = false, recovery, crossDevicePlan = false, startupLosses, extraRooms = 0, privateGroup = false,
  loopback = false, roomKind = 'group', upload, decidePlan, beforeRequest, native, dropEditReceipt = false, teammateMentions = false } = {}) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'cindy-g2-host-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(profile, 'app-data'));
  const layout = hostRuntimeLayout();
  const db = await openOwnerDatabase({ userDataDir: profile, ownerId,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath });
  const database = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => db.db.close() });
  setCurrentDbClient(database, ownerId);
  setSessionOpeningModelAdmission(async body => ({ model: 'stored-model', agentKind: 'cc', providerId: 'xd', ...body }));
  const scope = { id: randomUUID(), kind: roomKind, archived: false, name: 'Design review', state: 'joined', response_mode: 'mentioned',
    revision: 1, created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() };
  const rooms = [scope, ...Array.from({ length: extraRooms }, (_, index) => ({ ...scope, id: randomUUID(), name: `Review ${index + 1}` }))];
  const [humanId, botActor, assistantId, guestId, peerActor] = Array.from({ length: 5 }, () => randomUUID());
  const botId = 'cloud-buddy', peerId = 'desktop-buddy';
  for (const [id, name] of [[botId, 'Cloud buddy'], [peerId, 'Desktop buddy']]) {
    await database.drizzle.insert(botProfiles).values({ id, displayName: name, createdAt: t0, updatedAt: t0 }).run();
    await database.drizzle.insert(botProfileVersions).values({ id: randomUUID(), botId: id, version: 1, createdAt: t0 }).run();
  }
  const ref = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: 'bot-group', id: scope.id };
  const human = { id: humanId, kind: 'human', externalId: ownerId, name: 'Owner' };
  const actor = { id: botActor, kind: 'bot', externalId: botId, name: 'Cloud buddy', homeDeviceId: hostId };
  const peer = { id: peerActor, kind: 'bot', externalId: peerId, name: 'Desktop buddy', homeDeviceId: deskId };
  const cindy = { id: assistantId, kind: 'bot', externalId: 'group-assistant', name: 'Cindy' };
  const guest = { id: guestId, kind: 'human', externalId: 'other-account', name: 'Guest' };
  const actors = privateGroup ? [human, actor, peer, cindy] : [human, actor, peer, cindy, guest];
  const members = actors.map(a => ({ ...a, state: 'joined', role: a.id === humanId ? 'owner' : 'member',
    ownerActorId: a.id === guestId ? guestId : a.id === assistantId ? null : humanId,
    ...(a.kind === 'bot' ? { guestAccess: 'chat', accessRevision: 1 } : {}) }));
  const executions = new Map();
  const receipts = new Map();
  const plans = [];
  const messages = [];
  const requests = [];
  const emitted = [];
  const hooks = {};
  const failures = [];
  const waiting = new Set();
  const sockets = [];
  const sendCaps = { companionHome: true, workAvailabilityVersion: 1, workNotificationsVersion: 1,
    groupAssistant: 1, groupAssistantDevice: 1, executionExecutor: 1, groupSingleSpeaker: 1, groupDiscussionParity: 1,
    ...(teammateMentions ? { groupTeammateMentions: 1 } : {}) };
  let cursor = 0;
  let authority = true;
  const lostReceipts = new Map(Object.entries(startupLosses ?? {}));
  function lose(phase) {
    const remaining = lostReceipts.get(phase) ?? 0;
    if (remaining < 1) return;
    lostReceipts.set(phase, remaining - 1);
    throw new Error('REQUEST_TIMEOUT');
  }
  function push(socket, roomId, changes) {
    socket.emit('message', JSON.stringify({ type: 'changes',
      scope: roomId ? `conversation:${roomId}` : `actor:${humanId}`, cursor: String(++cursor), changes }));
  }
  function notice(rows) {
    const socket = sockets.at(-1);
    if (socket?.readyState === 1) push(socket, null, [{ type: 'work.available',
      data: { work: rows.map(row => ({ botId: row.bot_id, conversationId: row.conversation_id })) } }]);
  }
  function say(sender, text, extras = {}) {
    const value = { id: randomUUID(), authorId: sender.id, author: sender, seq: String(messages.length + 1),
      revision: 1, origin: 'user', conversationId: scope.id, threadRootId: null, content: [{ type: 'text', text }], created_at: new Date(t0).toISOString(), ...extras };
    messages.unshift(value);
    return value;
  }
  function enqueue(message, input = {}) {
    const value = { id: randomUUID(), conversation_id: message.conversationId, bot_id: botActor, source_message_id: message.id,
      requester_id: message.authorId, context_seq: message.seq, access_mode: message.authorId === humanId ? 'owner' : 'chat',
      access_revision: 1, status: 'queued', epoch: 1, created_at: new Date(t0).toISOString(), ...input };
    executions.set(value.id, value);
    notice([value]);
    return value;
  }
  async function request(route, _signal, method = 'GET', body, actorId, beforeHop, _readOnly, prepareHop) {
    if (prepareHop) await prepareHop();
    beforeHop?.();
    if (beforeRequest) await beforeRequest(route, method);
    requests.push({ route, method, body, actorId, at: Date.now() });
    if (native && method === 'POST' && route === '/conversations') {
      const created = { ...scope, ...body, id: randomUUID() };
      rooms.push(created);
      native.afterCreate?.();
      return created;
    }
    if (native && method === 'PATCH' && route === `/conversations/${scope.id}`) {
      if (native.expired) {
        native.expired = false;
        native.unauthorized?.();
        throw new ChatResponseError('TOKEN_EXPIRED', 401);
      }
      assert.equal(body.expectedRevision, scope.revision);
      return Object.assign(scope, body, { revision: scope.revision + 1 });
    }
    if (route === '/me') {
      lose('identity');
      return { actor: human, deviceId: hostId, capabilities: legacy ? {} : sendCaps, groupAssistantActorId: assistantId };
    }
    if (route === '/actors') { lose('directory'); return structuredClone(privateGroup ? [human, actor, peer] : actors); }
    if (route === '/conversations?limit=100') return rooms;
    if (route === '/executions/availability') {
      assert.equal(actorId, undefined, 'availability uses the signed-in account, not a delegated bot');
      lose('availability');
      return { items: body.botIds.map(id => ({ botId: id, enabled: true,
        pending: [...executions.values()].some(e => e.bot_id === id && e.status === 'queued') })) };
    }
    if (route === '/executions/claim') {
      if (receipts.has(body.operationId)) {
        const confirmed = receipts.get(body.operationId);
        if (confirmed.execution) lose('claim');
        return confirmed;
      }
      const bot = actors.find(a => a.id === actorId);
      const owner = body.executorId.startsWith('host-group:') ? hostId : deskId;
      const value = [...executions.values()].find(e => e.bot_id === actorId && e.status === 'queued'
        && (!body.executionId || e.id === body.executionId) && (actorId === assistantId || bot?.homeDeviceId === owner));
      if (value) {
        value.status = 'running';
        value.executorId = body.executorId;
      }
      const result = { execution: value ? structuredClone(value) : null };
      receipts.set(body.operationId, result);
      if (value) lose('claim');
      return result;
    }
    const room = rooms.find(item => route.startsWith(`/conversations/${item.id}/`));
    if (!room) throw new Error(`Unexpected fixture route ${method} ${route}`);
    const endpoint = route.slice(`/conversations/${room.id}`.length);
    const roomMessages = messages.filter(message => message.conversationId === room.id);
    if (endpoint === '/snapshot') return { room: { ...room }, members: structuredClone(members),
      messages: structuredClone(roomMessages), assistantComputers: [{ id: hostId, name: 'Cloud' }, { id: deskId, name: 'Desk' }],
      cursor: String(cursor), reads: [] };
    if (native && method === 'POST' && endpoint === '/read') {
      native.cursor = body;
      return { following: body.following };
    }
    if (native && method === 'POST' && endpoint === '/members') {
      const member = members.find(row => row.id === body.actorId);
      member.state = body.action === 'remove' ? 'removed' : 'invited';
      return member;
    }
    if (endpoint === '/members') return structuredClone(members);
    if (endpoint.startsWith('/messages?')) {
      const query = new URLSearchParams(endpoint.split('?')[1]);
      return roomMessages.filter(m => (!query.has('before') || BigInt(m.seq) < BigInt(query.get('before')))
        && (!query.has('threadRootId') || m.threadRootId === query.get('threadRootId')));
    }
    if (endpoint.startsWith('/execution-failures?')) return [...executions.values()].filter(e => e.status === 'failed' && e.conversation_id === room.id);
    if (endpoint === '/executions') {
      lose('scan');
      return [...executions.values()].filter(e => e.conversation_id === room.id).map(({ conversation_id: _omitted, ...e }) => ({ ...e }));
    }
    if (endpoint === '/plans' && method === 'POST') {
      const plan = { id: randomUUID(), kind: 'work', status: 'proposed', creator_id: humanId, revision: 1,
        organizer_id: body.organizerId, source_message_id: body.sourceMessageId, request_text: body.request, current_step: null,
        steps: body.steps.map((step, position) => ({ ...step, position, status: 'pending', botName: actors.find(a => a.id === step.botId).name })),
        created_at: new Date(t0).toISOString(), updated_at: new Date(t0).toISOString() };
      plans.push(plan);
      return plan;
    }
    if (endpoint.startsWith('/plans/') && method === 'POST') {
      if (receipts.has(body.operationId)) return receipts.get(body.operationId);
      const plan = plans.find(p => p.id === endpoint.split('/')[2]);
      assert.equal(body.expectedRevision, plan.revision);
      if (body.action === 'continue') lose('plan-continue');
      plan.revision++;
      if (['start', 'continue', 'retry'].includes(body.action)) {
        plan.current_step = body.action === 'start' ? 0 : body.action === 'continue' ? plan.current_step + 1 : plan.current_step;
        plan.status = 'running';
        plan.steps[plan.current_step].status = 'running';
        enqueue(roomMessages.find(m => m.id === plan.source_message_id), {
          bot_id: plan.steps[plan.current_step].botId, plan_id: plan.id, plan_step: plan.current_step,
        });
      } else plan.status = 'stopped';
      receipts.set(body.operationId, structuredClone(plan));
      if (body.action === 'continue') lose('plan-continue-receipt');
      return plan;
    }
    if (endpoint.startsWith('/plans')) {
      if (endpoint === '/plans') lose('plan-read');
      return structuredClone(plans);
    }
    if (endpoint === '/messages' && method === 'POST') {
      if (receipts.has(body.operationId)) return receipts.get(body.operationId);
      const bot = actors.find(a => a.id === actorId);
      const source = say(bot ?? human, '', { conversationId: room.id, content: body.content, ...(body.threadRootId ? { threadRootId: body.threadRootId } : {}) });
      const receipt = { id: source.id, revision: 1 };
      receipts.set(body.operationId, receipt);
      if (!bot && !body.deferExecution) {
        for (const mentioned of body.mentions ?? []) {
          if (mentioned === assistantId || actors.some(a => a.id === mentioned && a.kind === 'bot' && a.homeDeviceId === hostId))
            enqueue(source, { bot_id: mentioned });
        }
      }
      if (body.operationId?.startsWith('task-reply:')) lose('task-reply');
      if (body.operationId?.startsWith('task-card:')) lose('task-card');
      return receipt;
    }
    if (endpoint.startsWith('/messages/')) {
      const [, , id, action] = endpoint.split('/');
      const message = roomMessages.find(m => m.id === id);
      if (action === 'continue') {
        if (loopback && plans.some(plan => plan.status === 'waiting')) throw new ChatResponseError('PLAN_OPEN', 409);
        if (loopback && message && [...executions.values()].some(e => e.source_message_id === id && e.status === 'stopping')) {
          throw new ChatResponseError('DISCUSSION_ACTIVE', 409);
        }
        enqueue(message);
        return {};
      }
      if (action === 'cancel-planning') return {};
      if (!message) throw new ChatResponseError('MESSAGE_NOT_FOUND', 404);
      if (method === 'PATCH') {
        if (body.operationId?.startsWith('task-card:')) lose('task-card-edit');
        if (body.expectedRevision !== undefined) {
          if (message.revision !== body.expectedRevision) throw new ChatResponseError('REVISION_CONFLICT', 409);
          for (const e of executions.values()) {
            if (e.source_message_id === id && ['running', 'queued'].includes(e.status)) e.status = 'cancelled';
          }
        }
        message.content = body.content;
        return { id, revision: ++message.revision };
      }
      lose(`source:${id}`);
      return message;
    }
    if (endpoint.startsWith('/executions/')) {
      const [, , id, action] = endpoint.split('?')[0].split('/');
      const row = executions.get(id);
      if (!row) throw new ChatResponseError('EXECUTION_NOT_FOUND', 404);
      if (action === 'control') { row.status = row.status === 'queued' ? 'cancelled' : 'stopping'; return {}; }
      if (receipts.has(body.operationId)) return receipts.get(body.operationId);
      if (row.executorId !== body.executorId || row.epoch !== body.epoch) throw new ChatResponseError('STALE_EXECUTOR', 409);
      if (row.status === 'stopping' && body.action !== 'cancel') throw new ChatResponseError('STOP_REQUESTED', 409);
      if (['complete', 'fail', 'cancel'].includes(body.action)) {
        row.status = body.action === 'complete' ? 'succeeded' : body.action === 'fail' ? 'failed' : 'cancelled';
        if (body.detail) row.failure_code = body.detail.code ?? 'RUNTIME_ERROR';
        const origin = roomMessages.find(m => m.id === row.source_message_id);
        const threadRootId = row.target_thread_root_id ?? origin?.threadRootId ?? null;
        if (body.content) say(actors.find(a => a.id === row.bot_id), '', { conversationId: room.id, origin: 'bot', ...(threadRootId ? { threadRootId } : {}), content: body.content });
        const plan = plans.find(p => p.id === row.plan_id);
        if (plan) {
          plan.steps[row.plan_step].status = body.action === 'complete' ? 'done' : 'failed';
          plan.status = body.action === 'complete' && row.plan_step + 1 >= plan.steps.length ? 'done' : 'waiting';
          plan.revision++;
        }
        receipts.set(body.operationId, {});
        if (body.action === 'complete') lose('complete');
      }
      return {};
    }
    throw new Error(`Unexpected fixture route ${method} ${route}`);
  }
  let endpoint = 'https://chat.test';
  let chatServer;
  let networkRequest = request;
  let nextMessageFence;
  let dropReceipt;
  let afterMessagePost;
  const messagePost = (route, method) => method === 'POST' && route.endsWith('/messages');
  if (loopback) {
    chatServer = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
        const route = req.url.slice(3);
        const result = await request(route, undefined, req.method, body, req.headers['x-chat-actor']);
        if (dropEditReceipt && req.method === 'PATCH' && body?.expectedRevision !== undefined) {
          req.socket.destroy();
          return;
        }
        if (messagePost(route, req.method)) {
          await afterMessagePost?.(result.id);
          if (dropReceipt) {
            dropReceipt();
            req.socket.destroy();
            return;
          }
        }
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(error instanceof ChatResponseError ? error.status : 500);
        res.end(JSON.stringify(error instanceof ChatResponseError ? { error: { code: error.message } } : { code: 'FIXTURE_REQUEST_FAILED' }));
      }
    });
    await new Promise(resolve => chatServer.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${chatServer.address().port}`;
    let beforeNetwork;
    const serverApi = createHostServerApi({
      token() {
        if (beforeNetwork) queueMicrotask(beforeNetwork);
        beforeNetwork = undefined;
        return 'test-account-token';
      },
      refresh: async () => native?.refresh?.() ?? false, invalidate: async () => native?.invalidate?.(), locale: () => 'en',
    });
    const chatRequest = createHostGroupChatRequest({ endpoint: () => endpoint, serverApi });
    networkRequest = (route, signal, method, body, actorId, beforeHop, readOnly, prepareHop, beforeDispatch) => chatRequest(
      endpoint, route, signal, method, body, actorId,
      () => {
        beforeHop?.();
        if (native) beforeNetwork = () => native.beforeNetwork?.(route, method);
        if (messagePost(route, method)) {
          beforeNetwork = nextMessageFence;
          nextMessageFence = undefined;
        }
      }, readOnly, prepareHop, beforeDispatch,
    );
  }
  if (!loopback) t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: t0 });
  const advance = async (ms = 250) => { if (!loopback) t.mock.timers.tick(ms); await tick(); };
  let bound;
  let queue;
  let maker;
  let toolService;
  let confirmations;
  let pausedCardActivity;
  let failCardRegistration = false;
  let profileGeneration = 0;
  let profileHeld = false;
  let profileGenerationReads = 0;
  function launch() {
    maker = createFakeMaker();
    const messageStore = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: e => emitted.push(e) });
    queue = createInputQueue({
      getMaker: () => maker, readSession: createHostSessionReader(() => true, id => !!queue.groupLaneAdmission(id)),
      getOwner: getCurrentDbClientSnapshot, hub: { publish: e => emitted.push(e) },
      persistMessage: messageStore, getPersistedClientIds: getPersistedInputClientIds, persistQueueSnapshot: saveAgentInputQueueSnapshot,
      loadQueueSnapshot: loadAgentInputQueueSnapshotState, admitLocalRoute: async () => {},
      markStarted: markSessionTurnStartedDurable,
      markEnded: async (id, at) => { markSessionTurnEnded(id, at); await drainSessionActiveTurnWrites(id); },
      ...(recovery ? { createContextRecoveryRollover: ports => recovery(ports, maker), isContextRecoveryOpen: () => true } : {}),
      groupCardsActive: () => bound?.executionReady() === true,
      onGroupTerminal: terminal => bound?.settleLaneTurn(terminal)?.catch(error => failures.push(error)),
    });
    const readLocalActivity = createSessionActivityReader({
      getLiveSnapshot: id => queue.isTurnRunning(id) || queue.isTurnRecovering(id)
        ? projectSessionActivity({ sessionId: id, source: 'live', running: true }) : null,
      getPersistedFacts: readPersistedSessionActivityFacts, getLatestTerminal: readLatestSessionTerminal,
    });
    const toolAuthority = createHostGroupToolAuthority(key => key);
    const worktree = createHostWorktreeLifecycle(profile);
    const handoff = createHostSessionHandoff({
      input: queue, worktree, agents: () => ['claude-code'], isSelfDeviceId: id => id === hostId,
      readProviders: async () => [{ id: 'xd', name: 'Fixture', source: 'user', connected: true, agents: ['claude-code'],
        routing: { 'claude-code': { authStrategy: 'api-key' } }, models: { 'claude-code': [
          { id: 'stored-model', name: 'Fixture', displayName: 'Fixture', efforts: [] },
        ] } }],
      hasCindyAiApiKey: () => true, assertProviderExecutionSupported() {}, broadcastCreated() {},
    });
    const groupTasks = createHostGroupTaskTool({
      handoff: () => handoff, authority: toolAuthority, deviceId: () => hostId,
      activeInput: queue.activeGroupInput, provenance: queue.acceptedInputProvenance,
      isTaskCardOpener: (id, target) => bound?.isTaskCardOpener(id, target) === true,
      noteTaskReturn: (taskId, openerTaskId, inputClientId) => { bound?.noteTaskReturn(taskId, openerTaskId, inputClientId); },
      readSource: id => database.queryOne('SELECT title, model, agent_kind AS agentKind FROM sessions WHERE id = ?', [id]),
    });
    confirmations = createHostConfirmations({ current: () => true });
    toolService = createHostToolService({ profileDir: profile, ownerId, deviceId: () => hostId,
      current: () => getCurrentDbClientSnapshot()?.client === database,
      owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }), getGhost: () => null,
      getSession: id => maker.getSession(id), confirmations, t: key => key, groupTasks,
      taskActions: { input: id => queue.taskActionInput(id) },
    });
    bound = createHostGroupEntry({
      translate: key => key,
      changed: native?.changed,
      endpoint: () => endpoint, token: () => 'test-account-token', profileHeld: () => profileHeld,
      profileHoldGeneration() {
        profileGenerationReads++;
        lose('profile-generation');
        return profileGeneration;
      },
      request: networkRequest, captureAccess: () => () => { if (!authority) throw new Error('NO_CONTROL'); },
      openSocket: async () => {
        const socket = Object.assign(new EventEmitter(), {
          OPEN: 1, readyState: 1, sent: [],
          send(text) { this.sent.push(JSON.parse(text)); },
          ping() { this.emit('pong'); },
          terminate() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); },
        });
        sockets.push(socket);
        setImmediate(() => { socket.emit('open'); socket.emit('message', JSON.stringify({ type: 'ready', actorId: humanId })); });
        return socket;
      },
      execution: { deviceId: () => hostId, log: error => failures.push(error),
        bind(captured) {
          const bindings = bindHostGroupExecutionRuntime(captured, {
            input: queue, maker: () => maker, worktree, authority: toolAuthority,
            companionCanClaim: id => actors.some(a => a.externalId === id && a.homeDeviceId === hostId),
            readPrimaryRoute: async () => ({ harness: 'claude', model: 'stored-model', providerId: 'xd' }),
            openDefaults: async () => ({ agentKind: 'cc', model: 'stored-model', providerId: 'xd' }),
            sessionCreated: () => {}, pendingInteraction: id => waiting.has(id), translate: key => key,
            sessionPatched: (sessionId, patch, ownerStamp) => {
              emitted.push({ type: 'session_changed', sessionId, patch, ownerStamp });
              hooks.onSessionPatched?.();
            },
            async readLocalActivity(id) {
              const gate = pausedCardActivity;
              if (gate?.id === id) {
                pausedCardActivity = undefined;
                gate.entered.resolve();
                await gate.resume.promise;
              }
              return readLocalActivity(id);
            },
            decidePlan: decidePlan ?? (async () => ({ needsPlan: true, steps: [
              { botId: botActor, task: 'Draft the proposal' }, { botId: peerActor, task: 'Review the proposal' },
              ...(crossDevicePlan ? [{ botId: botActor, task: 'Apply the review' }] : []),
            ] })), log: { warn: (message, fields) => failures.push({ message, fields }) },
          });
          if (upload) bindings.local.media.upload = upload;
          if (failCardRegistration) {
            failCardRegistration = false;
            lostReceipts.set('profile-generation', 1);
          }
          return bindings;
        },
      },
    });
    bound.refreshExecution();
    return toolAuthority;
  }
  const tools = launch();
  async function closeRuntime() {
    bound.dispose();
    toolService.close();
    confirmations.close();
    await queue.dispose();
  }
  t.after(async () => {
    await closeRuntime();
    if (chatServer) {
      chatServer.closeAllConnections();
      await new Promise(resolve => chatServer.close(resolve));
    }
    try { assert.deepEqual(failures.filter(f => f instanceof Error), []); }
    finally { clearCurrentDbClient(); await database.dispose(); rmSync(profile, { recursive: true, force: true }); }
  });
  const get = (execution = true) => bound.get(context, { client: client(execution), ref });
  const act = (actionId, input, execution = true) => bound.invoke(context, {
    client: client(execution), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, resourceRef: ref, actionId, input,
  });
  const send = (text, targets = [botActor], division = false) => act('send', {
    text, division, mentions: { all: false, botIds: targets }, clientId: randomUUID(),
  });
  if (!legacy) {
    if (!startupLosses) {
      await until(() => bound.executionReady() && sockets[0]?.sent.length, 'the G2 account subscription');
      await advance();
    }
  } else await get();
  return { emitted, hooks, scope, rooms, human, botActor, actor, assistantId, guest, peerActor, actors, database, requests, sockets, messages, members, failures, executions, plans, waiting, chatEndpoint: endpoint,
    get, act, send, say, enqueue, notice, push, advance, tools, launch,
    listScheduleGroupRooms: () => bound.listScheduleGroupRooms(),
    listReadOnlyGroups: () => bound.list(context, { client: client(false), collectionId: BOT_GROUP_REMOTE_COLLECTION_ID }),
    groupEntry: () => bound,
    sqlite: db.db,
    profileHoldGeneration: () => profileGeneration,
    isProfileHeld: () => profileHeld,
    assertWritable() { if (profileHeld) throwIpcError('PRECONDITION_FAILED', 'Fixture profile is held'); },
    hold(value) { if (value && !profileHeld) profileGeneration++; profileHeld = value; },
    switchOwner(next = 'outbox-next-owner') {
      configureHostOwner({ userDataDir: profile, ownerId: next });
      setCurrentDbClient(database, next);
    },
    beforeMessageDispatch(action) { nextMessageFence = action; },
    afterMessagePost(action) { afterMessagePost = action; },
    dropMessageReceipt(afterPost = () => {}) { dropReceipt = afterPost; },
    async sendToSession(sessionId, args) {
      const provider = toolService.providers.find(p => p.name === 'cindy_helper');
      const agent = provider.toHostTools({ sessionId, agentKind: 'claude-code', workingDir: profile });
      try {
        const result = await agent.call('send_to_session', args);
        return JSON.parse(result.content.find(item => item.type === 'text').text);
      } finally { await agent.close(); }
    },
    move(id, homeDeviceId) {
      actors.find(actor => actor.id === id).homeDeviceId = homeDeviceId;
      push(sockets.at(-1), null, [{ type: 'actor.changed', entityId: id }]);
    },
    refreshExecution({ failRegistration = false } = {}) {
      failCardRegistration = failRegistration;
      bound.refreshExecution();
    },
    pauseCardActivity(id) {
      const gate = { id, entered: Promise.withResolvers(), resume: Promise.withResolvers() };
      pausedCardActivity = gate;
      t.after(() => gate.resume.resolve());
      return gate;
    },
    emitted, queue: () => queue, maker: () => maker, chat: request, loss: (phase, count = 1) => lostReceipts.set(phase, count),
    executionReady: () => bound.executionReady(), stopExecution: () => bound.stopExecution(),
    invalidateProfileGeneration() { profileGeneration++; },
    profileGenerationReads: () => profileGenerationReads,
    async restart() { await closeRuntime(); launch(); await until(() => bound.executionReady(), 'G2 restart'); },
    revoke: () => { authority = false; },
  };
}

for (const legacy of [false, true]) {
  test(`Host schedule picker projects advertised assistant capability (legacy=${legacy})`, async t => {
    const f = await fixture(t, { legacy, extraRooms: 1 });
    f.rooms[1].assistant = false;
    const expected = legacy ? undefined : true;
    const rooms = await f.listScheduleGroupRooms();
    assert.equal(rooms.find(group => group.id === f.scope.id)?.assistantEnabled, expected);
    assert.equal(rooms.find(group => group.id === f.rooms[1].id)?.assistantEnabled, legacy ? undefined : false);
    assert.equal(rooms.find(group => group.id === f.scope.id)?.supportsGroupAssistant, expected);
    const snapshots = f.requests.filter(({ route }) => route.endsWith('/snapshot')).length;
    const listed = await f.listReadOnlyGroups();
    assert.equal(listed.items.length, 2);
    assert.equal(f.requests.filter(({ route }) => route.endsWith('/snapshot')).length, snapshots);
    const detail = (await f.get(false)).blocks[0].data;
    assert.notEqual(detail.supportsGroupAssistant, true);
  });
}

async function groupIpcProxy(t, f, entries, bindings) {
  const getAuthState = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const route = createHostIpcRoute({ instanceId: 'group-ipc-live', entries,
    bindings,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: f.assertWritable,
  });
  const server = createHostServer({
    token: 'fixture', instanceId: 'group-ipc-live', ipcRoute: route, getAuthState,
    probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    serverLog: { info() {}, debug() {}, warn() {}, error() {} },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return createHostIpcProxy({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'fixture',
    instanceId: 'group-ipc-live', readOwner: getAuthState, applyAuthState() {} });
}

test('standalone Host edits a thread reply, reruns its active execution once, and returns the current revision on conflict', async t => {
  const f = await fixture(t, { loopback: true });
  const entry = findHostIpcEntry('maker:chat-server:editMessage');
  const bindings = groupMessageEditFamily.bind(testAssemblyContext({
    groupMessageEditor: f.groupEntry, assertWritable: f.assertWritable, profileHoldGeneration: f.profileHoldGeneration,
    localDbAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false },
  }));
  const proxy = await groupIpcProxy(t, f, [entry], bindings);
  const caller = { id: 'edit-window', signal: new AbortController().signal };
  const root = f.say(f.human, 'Root');
  const quote = { type: 'card', namespace: 'cindy.quote', schemaRevision: 1, fallback: 'Root',
    data: { messageId: root.id, authorName: 'Me', authorKind: 'user', excerpt: 'Root', attachmentCount: 0, attachmentName: null, seq: root.seq } };
  const media = { type: 'media', mediaId: randomUUID(), caption: 'spec.png' };
  const reply = f.say(f.human, '', { threadRootId: root.id, content: [quote, { type: 'text', text: 'Long report' }, media] });
  const oldRun = f.enqueue(reply, { bot_id: f.peerActor, status: 'running' });
  const input = { groupId: f.scope.id, messageId: reply.id, expectedRevision: 1, text: 'Summary', clientId: randomUUID() };
  const edit = input => proxy.invoke(entry, [input], caller);
  assert.deepEqual(await edit(input), { ok: true, revision: 2, rerun: 'restarted' });
  assert.equal(oldRun.status, 'cancelled');
  assert.deepEqual(reply.content, [quote, { type: 'text', text: 'Summary' }, media]);
  assert.deepEqual(await edit(input), { ok: true, revision: 2, unchanged: true });
  assert.deepEqual(await edit({ ...input, clientId: randomUUID(), text: 'Concurrent edit' }),
    { ok: false, errorCode: 'REVISION_CONFLICT', latestRevision: 2, latestText: 'Summary' });
  const continued = f.requests.filter(r => r.route.endsWith('/continue') && r.method === 'POST');
  assert.deepEqual(continued.map(r => r.route), [`/conversations/${f.scope.id}/messages/${reply.id}/continue`]);
  const other = f.say(f.guest, 'Private draft');
  assert.deepEqual(await edit({ ...input, messageId: other.id }), { ok: false, errorCode: 'AUTHOR_REQUIRED' });
  assert.deepEqual(await edit({ ...input, messageId: root.id, clientId: randomUUID() }), { ok: true, revision: 2 });
  assert.equal(f.requests.filter(r => r.route.endsWith('/continue') && r.method === 'POST').length, 1);
  const slow = f.say(f.human, 'Still stopping');
  f.enqueue(slow, { bot_id: f.peerActor, status: 'queued' });
  const stopping = f.enqueue(slow, { bot_id: f.peerActor, status: 'stopping' });
  const slowRoute = `/conversations/${f.scope.id}/messages/${slow.id}/continue`;
  const delayed = edit({ ...input, messageId: slow.id, clientId: randomUUID() });
  await until(() => f.requests.some(r => r.route === slowRoute), 'first Continue during stop');
  stopping.status = 'cancelled';
  assert.deepEqual(await delayed, { ok: true, revision: 2, rerun: 'restarted' });
  const attempts = f.requests.filter(r => r.route === slowRoute);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].body.operationId, attempts[1].body.operationId);
  const blocked = f.say(f.human, 'Pending plan');
  f.enqueue(blocked, { bot_id: f.peerActor, status: 'running' });
  f.plans.push({ id: randomUUID(), status: 'waiting' });
  assert.deepEqual(await edit({ ...input, messageId: blocked.id, clientId: randomUUID() }),
    { ok: true, revision: 2, rerun: 'blocked_by_plan' });
  assert.equal(blocked.content[0].text, 'Summary');
  const stopped = f.say(f.human, 'Waiting for a device');
  const waitingRun = f.enqueue(stopped, { bot_id: f.peerActor, status: 'running' });
  assert.deepEqual(await edit({ ...input, messageId: stopped.id, clientId: randomUUID(), rerunIfActive: false }), { ok: true, revision: 2 });
  assert.equal(waitingRun.status, 'cancelled');
  assert.ok(!f.requests.some(r => r.route.endsWith(`/${stopped.id}/continue`)));
  const writes = f.requests.filter(r => r.method === 'PATCH').length;
  f.hold(true);
  try {
    await assert.rejects(edit({ ...input, expectedRevision: 2, clientId: randomUUID() }));
    assert.equal(f.requests.filter(r => r.method === 'PATCH').length, writes);
  } finally {
    f.hold(false);
  }
});

test('revoking the profile lease during the group snapshot prevents the subsequent message edit', { timeout: 15_000 }, async t => {
  let retire;
  const f = await fixture(t, { loopback: true, beforeRequest(route, method) {
    if (method === 'GET' && route.endsWith('/snapshot')) retire?.();
  } });
  const profileDir = path.dirname(f.sqlite.name);
  const occupancy = await acquireHostAdmission(profileDir, {
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(occupancy.release);
  const ctx = testAssemblyContext({
    admission: occupancy.admission, profileDir, groupMessageEditor: f.groupEntry,
    assertWritable: f.assertWritable, profileHoldGeneration: f.profileHoldGeneration,
    localDbAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false },
  });
  assert.equal(ctx.admission.profile, realpathSync(profileDir));
  const entry = findHostIpcEntry('maker:chat-server:editMessage');
  const proxy = await groupIpcProxy(t, f, [entry], groupMessageEditFamily.bind(ctx));
  const source = f.say(f.human, 'Original content');
  let retired = false;
  retire = () => {
    retired = true;
    occupancy.release();
  };
  const result = await proxy.invoke(entry, [{ groupId: f.scope.id, messageId: source.id, expectedRevision: 1,
    clientId: randomUUID(), text: 'Updated' }], { id: 'edit-window', signal: new AbortController().signal }).catch(error => error);
  assert.equal(retired, true);
  assert.ok(result instanceof Error || result.ok === false, JSON.stringify(result));
  assert.equal(source.content[0].text, 'Original content');
  assert.ok(!f.requests.some(r => r.method === 'PATCH'));
});

test('a committed stop-only edit retires its Host planner after the PATCH receipt is lost', { timeout: 15_000 }, async t => {
  const planning = Promise.withResolvers();
  const decision = Promise.withResolvers();
  const f = await fixture(t, { loopback: true, dropEditReceipt: true,
    decidePlan: (_input, signal) => { planning.resolve(signal); return decision.promise; },
  });
  try {
    await f.send('Keep the room subscription active', [f.botActor]);
    const socket = f.sockets[0];
    await until(() => socket.sent.some(m => m.type === 'subscribe' && m.scope === `conversation:${f.scope.id}`), 'room change subscription');
    await f.send('Plan this work', [], true);
    const signal = await planning.promise;
    const source = f.messages.find(m => m.content.some(block => block.text === 'Plan this work'));
    const saved = await f.groupEntry().editMessage({ groupId: f.scope.id, messageId: source.id, expectedRevision: 1,
      text: 'Keep this as a note', clientId: randomUUID(), rerunIfActive: false }, f.assertWritable, new AbortController().signal);
    assert.equal(saved.ok, false);
    assert.equal(source.revision, 2);
    assert.equal(source.content[0].text, 'Keep this as a note');
    f.push(socket, f.scope.id, [{ type: 'message.deleted', entityId: randomUUID() }]);
    assert.equal(signal.aborted, false);
    f.push(socket, f.scope.id, [{ type: 'message.updated', entityId: source.id, data: { revision: source.revision } }]);
    assert.equal(signal.aborted, true);
    decision.resolve({ needsPlan: false });
    await f.get();
    assert.ok(!f.requests.some(r => r.route.endsWith(`/${source.id}/continue`)));
    assert.ok(![...f.executions.values()].some(e => e.source_message_id === source.id));
  } finally { decision.resolve({ needsPlan: false }); }
});

test('Stop wins while a Host edit is waiting for its room snapshot', { timeout: 15_000 }, async t => {
  const gates = new Map();
  const f = await fixture(t, { loopback: true, beforeRequest(route, method) {
    const key = `${method} ${route.split('?')[0]}`;
    const gate = gates.get(key);
    if (gate) {
      gates.delete(key);
      gate.entered.resolve();
      return gate.resume.promise;
    }
  } });
  const source = f.say(f.human, 'Original instruction');
  const old = f.enqueue(source, { bot_id: f.peerActor, status: 'queued' });
  const room = `/conversations/${f.scope.id}`;
  function pauseNext(key) {
    const gate = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
    gates.set(key, gate);
    return gate;
  }
  const snapshot = pauseNext(`GET ${room}/snapshot`);
  const control = pauseNext(`POST ${room}/executions/${old.id}/control`);
  const patch = pauseNext(`PATCH ${room}/messages/${source.id}`);
  try {
    const saving = f.groupEntry().editMessage({ groupId: f.scope.id, messageId: source.id, expectedRevision: 1,
      text: 'Updated instruction', clientId: randomUUID(), rerunIfActive: true }, f.assertWritable, new AbortController().signal);
    await snapshot.entered.promise;
    const stopping = f.act('stop', {});
    await control.entered.promise;
    snapshot.resume.resolve();
    await patch.entered.promise;
    control.resume.resolve();
    await stopping;
    assert.equal(old.status, 'cancelled');
    patch.resume.resolve();
    const saved = await saving;
    assert.equal(saved.ok, true);
    assert.equal(saved.revision, 2);
    assert.equal(source.content[0].text, 'Updated instruction');
    assert.ok(!f.requests.some(r => r.route.endsWith(`/${source.id}/continue`)));
    assert.deepEqual([...f.executions.values()].filter(e => e.source_message_id === source.id).map(e => e.id), [old.id]);
  } finally {
    snapshot.resume.resolve(); control.resume.resolve(); patch.resume.resolve();
  }
});

test('Host group lists keep the last spoken message behind the snapshot and the first main page', async t => {
  const f = await fixture(t);
  const createdAt = new Date().toISOString();
  const spoken = f.say(f.human, 'Earlier main chat', { createdAt });
  for (let i = 0; i < 21; i++) f.say(f.human, 'Member joined', { origin: 'system', createdAt });
  for (let i = 0; i < 100; i++) f.say(f.human, 'Topic reply', { threadRootId: spoken.id, createdAt });
  const entry = createHostGroupEntry({
    translate: key => key,
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    captureAccess: () => () => {},
    request: async (route, ...args) => {
      const result = await f.chat(route, ...args);
      if (route.endsWith('/snapshot')) return { ...result, messages: result.messages.slice(0, 100) };
      if (route.includes('/messages?limit=20')) return result.filter(message => !message.threadRootId).slice(0, 20);
      return result;
    },
  });
  t.after(() => entry.dispose());
  const desktop = await entry.listDesktopGroups();
  assert.equal(desktop.ok, true);
  assert.equal(desktop.groups[0].lastMessage?.messageId, spoken.id);
  assert.equal((await entry.listScheduleGroupRooms())[0].lastMessage?.messageId, spoken.id);
});

async function outboxFixture(t, afterService, options = {}) {
  const f = await fixture(t, { ...options, loopback: true });
  const owner = () => {
    const stamp = getActiveDataOwnerPushStamp();
    return { dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration };
  };
  const createRuntime = () => createHostBotGroupOutboxRuntime({
    currentOwner: owner, boundaryPending: () => false,
    holdGeneration: f.profileHoldGeneration, isProfileHeld: f.isProfileHeld, assertWritable: f.assertWritable,
    ownerRoot: () => ownerScopedUserDataPath('bot-group-outbox'), db: () => f.database, parseBlobUrl: () => null,
    groupEntry: () => {
      const group = f.groupEntry();
      if (!afterService) return group;
      return { ...group, async sendOutboxMessage(...args) {
        const result = await group.sendOutboxMessage(...args);
        afterService(result);
        return result;
      } };
    },
    publish() {},
  });
  let runtime = createRuntime();
  const command = findHostIpcEntry('maker:bot-group:outbox-command');
  const send = findHostIpcEntry(options.pluginCard ? 'maker:bot-group:send:v2' : 'maker:bot-group:send');
  const entries = [findHostIpcEntry('maker:bot-group:outbox'), command, send];
  const proxy = await groupIpcProxy(t, f, entries, Object.fromEntries(entries.map(({ channel }) => [channel,
    (args, ctx) => makerBotGroupOutboxIpcBindings(runtime)[channel](args, ctx)])));
  t.after(() => runtime.dispose());
  const windowAbort = new AbortController();
  let document = { id: 'window-1', signal: windowAbort.signal };
  const cmd = (action, fields, caller = document) => proxy.invoke(command, [{ owner: owner(), action, ...fields }], caller);
  const input = { groupId: f.scope.id, clientId: 'outbox-live-message', text: options.pluginCard ? '' : 'Fixture', mentions: { all: false, botIds: [] },
    ...(options.pluginCard ? { pluginCard: options.pluginCard } : {}),
    ...(options.conversationKind ? { conversationKind: options.conversationKind } : {}),
    ...(options.division ? { division: true } : {}) };
  async function submit(input, enqueueOperationId, createdAt, files = []) {
    const { entry } = await cmd('enqueue', { enqueueOperationId, entry: {
      input, status: 'sending', createdAt, after: 0, draft: input.text, tracked: [], attachments: [],
      files, attachmentScope: input.groupId, signature: 'fixture',
    } });
    const claim = () => cmd('claim', { groupId: input.groupId, clientId: input.clientId, entryRevision: entry.entryRevision });
    const { execution } = await claim();
    const attachments = files.map(file => ({ ...file, originalName: file.name }));
    if (files.length) await cmd('prepared', { execution, prepared: files, attachments });
    return {
      claim,
      send: () => proxy.invoke(send, [files.length ? { ...input, attachments } : input, execution], document),
      posts: () => f.requests.filter(req => req.method === 'POST' && req.body?.operationId === input.clientId).length,
    };
  }
  const { claim, send: sendFirst, posts } = await submit(input, 'submitted', 1);
  const root = ownerScopedUserDataPath();
  const files = name => {
    const dir = path.join(root, name);
    return existsSync(dir) ? readdirSync(dir, { recursive: true }).sort()
      .filter(file => file.endsWith('.json') || file.endsWith('.bak'))
      .map(file => path.join(dir, file)) : [];
  };
  return {
    f, claim, root, cmd,
    send: sendFirst, posts,
    async closeDocument() {
      const closing = document;
      windowAbort.abort();
      document = { id: 'window-2', signal: new AbortController().signal };
      await cmd('release', {}, { ...closing, signal: document.signal });
    },
    submitWithFiles: files => submit({ ...input, clientId: 'outbox-with-files' }, 'submitted-with-files', 2, files),
    submitSuccessor: () => submit({ ...input, clientId: 'outbox-successor-message', text: 'Next message' }, 'submitted-successor', 2),
    restart() { runtime.dispose(); runtime = createRuntime(); },
    recover: () => runtime.recoverReceipts(),
    files,
    facts: () => ({
      files: ['bot-group-outbox', 'chat-send-journal'].flatMap(name => files(name)
        .map(file => [file, readFileSync(file, 'utf8'), statSync(file).mtimeMs])),
      dbWrites: f.sqlite.prepare('SELECT total_changes() AS count').get().count,
    }),
  };
}

test('outbox delivers a standalone plugin card through the Host proxy and group service', async t => {
  const pluginCard = { type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
    data: { pluginId: 'c' + 'p'.repeat(24), scope: 'public' }, fallback: '[插件] GitHub' };
  const h = await outboxFixture(t, undefined, { pluginCard });
  assert.equal((await h.send()).ok, true);
  const posts = h.f.requests.filter(req => req.method === 'POST' && req.body?.operationId === 'outbox-live-message');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body.content, [pluginCard]);
});

test('outbox dispatch uses the real group service and fences the last hop', async t => {
  for (const scenario of ['normal', 'hold', 'hold cycle', 'owner switch', 'lost receipt', 'lost receipt while held']) {
    await t.test(scenario, async t => {
      const h = await outboxFixture(t);
      const { f, claim, cmd, posts } = h;
      if (scenario === 'owner switch') f.beforeMessageDispatch(f.switchOwner);
      if (scenario === 'hold') f.beforeMessageDispatch(() => f.hold(true));
      if (scenario === 'hold cycle') f.beforeMessageDispatch(() => { f.hold(true); f.hold(false); });
      if (scenario === 'lost receipt') f.dropMessageReceipt();
      if (scenario === 'lost receipt while held') f.dropMessageReceipt(() => f.hold(true));

      const delivery = h.send();
      if (scenario === 'normal') {
        assert.equal((await delivery).ok, true);
        assert.equal(posts(), 1);
      } else {
        const lost = scenario.startsWith('lost receipt');
        const code = scenario === 'owner switch' ? 'OWNER_CHANGED' : lost ? 'RESULT_UNKNOWN' : 'PRECONDITION_FAILED';
        await assert.rejects(delivery, { code });
        assert.equal(posts(), lost ? 1 : 0);
        if (scenario === 'lost receipt while held') {
          h.restart();
          f.hold(false);
        }
        if (lost) {
          const { entries: [failed] } = await cmd('snapshot');
          assert.equal(failed.status, 'failed');
          await assert.rejects(claim(), /OUTBOX_NOT_CLAIMABLE/);
          assert.equal(posts(), 1);
        }
      }
    });
  }
});

test('outbox Chat Server fixture returns a fixed JSON error for unknown routes', async t => {
  const { f } = await outboxFixture(t);
  const response = await fetch(new URL('/api/unknown-fixture-route', f.chatEndpoint));
  assert.equal(response.status, 500);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), { code: 'FIXTURE_REQUEST_FAILED' });
});

test('outbox sends to a direct room only with the direct conversation kind', async t => {
  for (const conversationKind of ['direct', 'group']) await t.test(conversationKind, async t => {
    const h = await outboxFixture(t, undefined, { roomKind: 'direct',
      conversationKind: conversationKind === 'direct' ? 'direct' : undefined });
    const result = await h.send();
    assert.equal(result.ok, conversationKind === 'direct');
    assert.equal(h.posts(), conversationKind === 'direct' ? 1 : 0);
  });
});

test('outbox commits its receipt after the submitting window closes', { timeout: 10_000 }, async t => {
  const receipt = Promise.withResolvers();
  const posted = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const h = await outboxFixture(t, settled.resolve);
  h.f.afterMessagePost(async messageId => { posted.resolve(messageId); await receipt.promise; });
  const delivery = assert.rejects(h.send());
  try {
    const messageId = await posted.promise;
    await h.closeDocument();
    await delivery;
    receipt.resolve();
    assert.deepEqual(await settled.promise, { ok: true, messageId });
    const { entries: [sent] } = await h.cmd('snapshot');
    assert.equal(sent.status, 'sent');
    assert.equal(sent.messageId, messageId);
    assert.equal(h.posts(), 1);
  } finally { receipt.resolve(); }
});

test('outbox prepares a local file before passing it to the media uploader', async t => {
  const uploads = [];
  const h = await outboxFixture(t, undefined, { upload: async (roomId, source, attachments) => {
    if (!attachments.length) return [];
    uploads.push({ roomId, source, attachment: attachments[0], text: readFileSync(attachments[0].path, 'utf8') });
    return [{ type: 'media', mediaId: 'fixture-media', caption: attachments[0].name }];
  } });
  assert.equal((await h.send()).ok, true);
  const file = path.join(h.root, 'picked.txt');
  writeFileSync(file, 'picked file');
  const send = await h.submitWithFiles([{ id: 'file-id', name: 'picked.txt', path: file, category: 'text', mimeType: 'text/plain' }]);
  assert.equal((await send.send()).ok, true);
  assert.equal(send.posts(), 1);
  assert.deepEqual(uploads, [{ roomId: h.f.scope.id, source: 'outbox-with-files', text: 'picked file',
    attachment: { id: 'file-id', name: 'picked.txt', path: file, category: 'text', mimeType: 'text/plain', size: 11, url: null } }]);
});

test('outbox arranges an acknowledged request only under its original profile lease', async t => {
  for (const scenario of ['unchanged lease', 'hold and release']) await t.test(scenario, async t => {
    const h = await outboxFixture(t, undefined, { division: true });
    const { f } = h;
    const queue = { id: randomUUID(), kind: 'talk', status: 'waiting', creator_id: f.human.id, revision: 1 };
    f.plans.push(queue);
    if (scenario === 'hold and release') f.afterMessagePost(() => {
      f.hold(true);
      f.hold(false);
    });
    const result = await h.send();
    assert.equal(result.ok, true);
    assert.equal(h.posts(), 1);
    assert.equal(f.requests.find(({ body }) => body?.operationId === 'outbox-live-message').body.deferExecution, true);
    if (scenario === 'unchanged lease') {
      await until(() => f.plans.some(plan => plan.source_message_id === result.messageId), 'the acknowledged request arrangement');
      assert.equal(queue.status, 'stopped');
    } else {
      await h.recover();
      const { entries: [pending] } = await h.cmd('snapshot');
      assert.equal(pending.errorKey, 'newChat.remoteOutbox.deliveryUnconfirmed');
      await assert.rejects(h.claim(), /OUTBOX_NOT_CLAIMABLE/);
      assert.equal(queue.status, 'waiting');
      assert.equal(f.plans.length, 1);
      assert.deepEqual(f.failures.filter(item => item.message === 'Waiting queue could not be ended'), []);
      assert.equal(h.posts(), 1);
    }
  });
});

test('outbox recovers only durable group receipts across hold boundaries', async t => {
  for (const scenario of ['200 during hold', 'journal committed before release', 'journal committed before restart', 'owner switch',
    'process memory lost', 'outbox row replaced', 'journal intent replaced']) {
    await t.test(scenario, async t => {
      let upstreamId;
      let beforeHold;
      const onDisk = scenario === 'journal committed before release' || scenario === 'journal committed before restart';
      const enterHold = () => {
        beforeHold = h.facts();
        h.f.hold(true);
        h.f.stopExecution();
      };
      const h = await outboxFixture(t, result => {
        if (onDisk && result.ok) enterHold();
      });
      const { f, cmd, posts } = h;
      f.afterMessagePost(id => {
        upstreamId = id;
        if (!onDisk) enterHold();
      });
      assert.deepEqual(await h.send(), { ok: true, messageId: upstreamId });
      assert.equal(posts(), 1);
      const [journal] = h.files('chat-send-journal');
      const [outbox] = h.files('bot-group-outbox');
      const savedJournal = () => JSON.parse(readFileSync(journal, 'utf8'));
      const savedOutbox = () => JSON.parse(readFileSync(outbox, 'utf8'));
      assert.equal(savedJournal().receipt, onDisk ? upstreamId : undefined);
      assert.equal(savedOutbox().deliveryPending, true);

      if (scenario === 'journal committed before restart') h.restart();
      const read = async () => (await cmd('snapshot')).entries[0];
      const duringHold = await read();
      if (onDisk) assert.equal(duringHold.messageId, upstreamId);
      else assert.equal(duringHold.errorKey, 'newChat.remoteOutbox.deliveryUnconfirmed');
      await h.recover();
      assert.deepEqual(h.facts(), beforeHold, 'hold permits no receipt file or SQLite writes');

      if (scenario === 'owner switch') {
        f.switchOwner();
        assert.deepEqual((await cmd('snapshot')).entries, []);
        f.hold(false);
        await h.recover();
        assert.deepEqual((await cmd('snapshot')).entries, []);
        f.switchOwner(ownerId);
        assert.deepEqual(h.facts(), beforeHold, 'the other owner cannot settle the original files');
      }
      if (scenario === 'process memory lost') {
        h.restart();
        f.hold(false);
        await f.restart();
      }
      if (scenario === 'outbox row replaced') {
        writeFileSync(outbox, JSON.stringify({ ...savedOutbox(), entryRevision: 2, status: 'failed', deliveryPending: undefined }));
      }
      if (scenario === 'journal intent replaced') {
        const row = savedJournal();
        writeFileSync(journal, JSON.stringify({ ...row, intent: { ...row.intent, body: { replacement: true } } }));
      }
      const beforeResume = h.facts();
      f.hold(false);
      await h.recover();
      const recovered = await read();
      if (scenario === 'owner switch' || scenario === 'process memory lost' || scenario === '200 during hold'
        || scenario === 'journal intent replaced') {
        assert.equal(recovered.errorKey, 'newChat.remoteOutbox.deliveryUnconfirmed');
        await assert.rejects(h.claim(), /OUTBOX_NOT_CLAIMABLE/);
        assert.deepEqual(h.facts(), beforeResume);
      } else if (scenario === 'outbox row replaced') {
        assert.equal(recovered.entryRevision, 2);
        assert.equal(recovered.status, 'failed');
        assert.deepEqual(h.facts(), beforeResume);
      } else {
        assert.equal(recovered.status, 'sent');
        assert.equal(savedOutbox().messageId, upstreamId);
        assert.equal(savedOutbox().status, 'sent');
        assert.equal(savedOutbox().deliveryPending, undefined);
        assert.equal(savedJournal().receipt, upstreamId);
      }
      if (scenario === 'journal intent replaced' || scenario === '200 during hold') {
        const replacement = readFileSync(journal, 'utf8');
        const pending = readFileSync(outbox, 'utf8');
        f.afterMessagePost(undefined);
        await f.restart();
        const successor = await h.submitSuccessor();
        assert.equal((await successor.send()).ok, true);
        assert.equal(successor.posts(), 1);
        assert.equal(readFileSync(journal, 'utf8'), replacement);
        assert.equal(readFileSync(outbox, 'utf8'), pending);
      }
      assert.equal(posts(), 1);
    });
  }
});

for (const { scenario, humanNamesake, expectedMention } of [
  { scenario: 'unique short name', humanNamesake: false, expectedMention: true },
  { scenario: 'human full name takes priority', humanNamesake: true, expectedMention: false },
]) {
  test(`routes Host group reply mentions: ${scenario}`, async t => {
    const f = await fixture(t, { teammateMentions: true });
    const owner = f.members.find(member => member.id === f.guest.id);
    owner.name = 'Alice';
    const peer = f.members.find(member => member.id === f.peerActor);
    Object.assign(peer, { name: 'Luna', displayName: humanNamesake ? 'Luna' : undefined, ownerActorId: owner.id });
    if (humanNamesake) f.members.push({ ...owner, id: randomUUID(), name: 'Luna' });

    const row = f.enqueue(f.say(f.human, 'Ask the other teammate'));
    await f.advance();
    const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the Host group input');
    done(session, '@Luna please take over');
    await until(() => row.status === 'succeeded', 'the Host group reply');
    const complete = f.requests.find(request => request.body?.action === 'complete' && request.route.includes(row.id));
    assert.deepEqual(complete.body.mentions, expectedMention ? [peer.id] : undefined);
  });
}

test('uses the account socket and same claim and result receipts on loss and reconnect', async t => {
  const f = await fixture(t);
  const group = (await f.get()).blocks[0];
  assert.equal(group.primitive, BOT_GROUP_EXECUTION_PRIMITIVE);
  assert.equal(group.data.supportsGroupExecution, true);
  assert.equal(group.data.supportsPersonalMask, false);
  const old = (await f.get(false)).blocks[0];
  assert.equal(old.primitive, BOT_GROUP_READ_ONLY_PRIMITIVE);
  assert.equal(old.data.supportsGroupExecution, false);
  await assert.rejects(f.act('send', {}, false), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(f.sockets.length, 1, 'execution and the remote viewer share the G1 socket');
  assert.deepEqual(f.sockets[0].sent[0], { type: 'auth', token: 'test-account-token' });
  f.loss('claim', 2);
  await f.send('Write an owner reply');
  const row = [...f.executions.values()][0];
  f.notice([row, row, row]);
  await f.advance();
  await until(() => row.status === 'running', 'the server commit without a claim reply');
  f.sockets[0].terminate();
  await f.advance(1_000);
  await until(() => f.sockets[1]?.sent.length, 'the resumed account subscription during claim recovery');
  for (let i = 0; i < 7; i++) await f.advance(1_000);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the persisted Host input reaching the vendor');
  assert.match(session.sent[0], /Write an owner reply/);
  assert.equal(session.sendOptions[0].toolsDisabled, undefined);
  const claim = f.requests.filter(req => req.route === '/executions/claim');
  assert.equal(claim.length, 3);
  assert.deepEqual(claim[1].body, claim[0].body);
  assert.deepEqual(claim[2].body, claim[0].body);
  assert.equal(claim[0].actorId, f.botActor);
  assert.equal(claim[0].body.directRoomVersion, undefined);
  assert.equal(await dbLaneCount(session.id), 1);
  f.loss('complete');
  done(session);
  await until(() => row.status === 'succeeded', 'the committed completion');
  f.sockets[1].terminate();
  await f.advance(2_000);
  await until(() => f.sockets[2]?.sent.length, 'the resumed account subscription during completion recovery');
  for (let i = 0; i < 10; i++) await f.advance(2_000);
  const deliveries = f.requests.filter(req => req.body?.action === 'complete');
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[1].body, deliveries[0].body);
  assert.equal(f.messages.filter(message => message.content.some(block => block.text === 'Done on the cloud')).length, 1);
  assert.equal(session.sent.length, 1);
  await f.restart();
  await f.advance();
  assert.deepEqual(f.maker().listActiveSessions(), [], 'a stored succeeded execution is not re-dispatched on startup');
  await f.get();
  const idleRequests = f.requests.length;
  await f.advance(60_000);
  assert.equal(f.requests.length, idleRequests, 'an idle G2 view never polls Chat Server');
  f.revoke();
  await assert.rejects(f.send('Revoked controller'));
});

test('retries the directory and availability after reconnect with no new work notice', async t => {
  const f = await fixture(t);
  const reads = route => f.requests.filter(request => request.route === route).length;
  const beforeDirectory = reads('/actors');
  const beforeAvailability = reads('/executions/availability');
  f.loss('directory');
  f.loss('availability', 2);
  f.sockets[0].terminate();
  f.enqueue(f.say(f.human, 'Queued while the account socket was down'));
  await f.advance(1_000);
  await until(() => f.sockets[1]?.sent.length, 'the reconnected account feed');
  for (let i = 0; i < 19; i++) await f.advance(1_000);
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the work discovered by the retried availability');
  assert.match(session.sent[0], /Queued while the account socket was down/);
  assert.equal(reads('/actors') - beforeDirectory, 2);
  assert.equal(reads('/executions/availability') - beforeAvailability, 3);
  assert.equal(reads('/executions/claim'), 1);
});

test('refreshes group assistant availability while the Host stays idle', async t => {
  const f = await fixture(t);
  const probes = () => f.requests.filter(request => request.route === '/executions/availability');
  await until(() => probes().length >= 1, 'the initial availability probe');
  const initial = probes().length;
  for (let cycle = 1; cycle <= 3; cycle++) {
    await f.advance(30_000);
    await f.advance();
    await until(() => probes().length >= initial + cycle, `availability probe ${cycle} while idle`);
  }
  const idle = probes().slice(initial);
  for (const probe of idle) {
    assert.equal(probe.method, 'POST');
    assert.ok(probe.body.botIds.includes(f.assistantId), 'availability includes the bound group assistant');
    assert.equal(probe.body.deviceName, readHostDeviceName(), 'availability includes the Host device name');
  }
  f.stopExecution();
  const stopped = probes().length;
  await f.advance(90_000);
  assert.equal(probes().length, stopped, 'a disposed executor stops probing availability');
});

test('recovers group executor startup after identity and directory failures', async t => {
  const f = await fixture(t, { startupLosses: { identity: 1, directory: 2 } });
  const reads = route => f.requests.filter(request => request.route === route).length;
  await until(() => f.failures.length === 1, 'the failed identity startup');
  const queued = f.enqueue(f.say(f.human, 'Waiting before the Host subscribes'));
  await f.advance(1_000);
  assert.equal(reads('/me'), 1);
  assert.equal(f.sockets.length, 0);
  await f.advance(1_500);
  await until(() => f.failures.length === 2, 'the failed directory retry');
  await f.advance(2_000);
  assert.equal(reads('/me'), 2);
  await f.advance(2_500);
  await until(() => f.executionReady() && f.sockets[0]?.sent.length, 'the recovered account feed');
  await f.advance();
  await until(() => reads('/executions/availability') === 1, 'startup availability discovering queued work');
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the work claimed after startup recovery');
  assert.match(session.sent[0], /Waiting before the Host subscribes/);
  assert.equal(queued.status, 'running');
  assert.equal(reads('/me'), 3);
  assert.equal(reads('/actors'), 3);
  assert.equal(f.sockets.length, 1);
});

test('cancels a pending startup retry when the Host stops group execution', async t => {
  const f = await fixture(t, { startupLosses: { identity: 1 } });
  await until(() => f.failures.length === 1, 'the startup error before stopping');
  f.stopExecution();
  const reads = f.requests.length;
  await f.advance(60_000);
  assert.equal(f.requests.length, reads);
  assert.equal(f.executionReady(), false);
  assert.equal(f.sockets.length, 0);
});

test('retries a busy companion scan with the first turn still running', async t => {
  const f = await fixture(t);
  const root = f.say(f.human, 'Work in the main timeline');
  const first = f.enqueue(root);
  await f.advance();
  const main = await until(() => f.maker().listActiveSessions().find(routeActor), 'the running main lane');
  const scans = () => f.requests.filter(request => request.route === `/conversations/${f.scope.id}/executions`).length;
  const before = scans();
  f.loss('scan');
  const source = f.say(f.human, 'Work independently in the thread', { threadRootId: root.id });
  f.loss(`source:${source.id}`);
  const second = f.enqueue(source);
  await f.advance();
  await until(() => scans() === before + 1, 'the failed room scan');
  await tick();
  await f.advance(1_000);
  assert.equal(second.status, 'queued');
  assert.equal(scans(), before + 1, 'a fresh scan waits for the backoff');
  await f.advance(1_500);
  await until(() => scans() === before + 2, 'the scan whose source lookup times out');
  await tick();
  assert.equal(second.status, 'queued');
  await f.advance(4_500);
  const thread = await until(() => f.maker().listActiveSessions().find(candidate => candidate !== main && routeActor(candidate)), 'the other lane after the retried scan');
  assert.match(thread.sent[0], /Work independently in the thread/);
  assert.equal(first.status, 'running');
  assert.equal(second.status, 'running');
  assert.equal(scans(), before + 3);
});

test('wakes work deferred while resolving the active companion lane', async t => {
  const f = await fixture(t);
  const root = f.say(f.human, 'Stay in the main timeline');
  f.loss(`source:${root.id}`);
  const first = f.enqueue(root);
  await f.advance();
  const main = await until(() => f.maker().listActiveSessions().find(routeActor), 'the original turn despite a failed lane lookup');
  const next = f.enqueue(f.say(f.human, 'Continue in another thread', { threadRootId: root.id }));
  await f.advance();
  assert.equal(next.status, 'queued');
  await f.advance(2_000);
  await f.advance();
  const thread = await until(() => f.maker().listActiveSessions().find(candidate => candidate !== main && routeActor(candidate)), 'the other lane after lookup recovery');
  assert.match(thread.sent[0], /Continue in another thread/);
  assert.equal(first.status, 'running');
  assert.equal(next.status, 'running');
});

test('drains every advertised room in bounded batches while the first room stays busy', async t => {
  const f = await fixture(t, { extraRooms: 5 });
  const first = f.enqueue(f.say(f.human, 'Keep this first room running'));
  await f.advance();
  const main = await until(() => f.maker().listActiveSessions().find(routeActor), 'the original running group');
  const before = f.requests.length;
  const work = f.rooms.slice(1).map(room => f.enqueue(f.say(f.human, `Work independently in ${room.name}`, { conversationId: room.id })));
  for (let i = 0; i < 8; i++) await f.advance();
  const sessions = await until(() => {
    const active = f.maker().listActiveSessions().filter(routeActor);
    return active.length === f.rooms.length && active;
  }, 'all the announced rooms reaching the vendor');
  assert.equal(first.status, 'running');
  assert.equal(main.sent.length, 1);
  assert.ok(work.every(row => row.status === 'running'));
  for (const room of f.rooms.slice(1)) {
    assert.equal(sessions.filter(session => session.sent[0].includes(`Work independently in ${room.name}`)).length, 1);
  }
  const scans = f.requests.slice(before).filter(req => /^\/conversations\/[^/]+\/executions$/.test(req.route));
  assert.ok(Object.values(Object.groupBy(scans, request => request.at)).every(batch => batch.length <= 4));
  const liveScopes = new Set();
  for (const event of f.sockets[0].sent) {
    if (!event.scope?.startsWith('conversation:')) continue;
    if (event.type === 'subscribe') liveScopes.add(event.scope);
    if (event.type === 'unsubscribe') liveScopes.delete(event.scope);
    assert.ok(liveScopes.size <= 4);
  }
});

function dbLaneCount(id) {
  return getCurrentDbClientSnapshot().client.queryOne(
    'SELECT COUNT(*) AS count FROM bot_session_links WHERE session_id = ? AND role = ?', [id, 'group'],
  ).then(row => row.count);
}

test('stops new claims at a home move, and settles the already leased input once', async t => {
  const f = await fixture(t);
  const first = f.enqueue(f.say(f.human, 'Existing lease'));
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'Host lane dispatch');
  f.actor.homeDeviceId = deskId;
  f.push(f.sockets[0], null, [{ type: 'actor.changed', entityId: f.botActor }]);
  const next = f.enqueue(f.say(f.human, 'Desktop owns the next claim'));
  await f.advance();
  const desktopClaim = await f.chat('/executions/claim', null, 'POST', {
    operationId: randomUUID(), executorId: 'desktop-fixture', executionId: next.id, accessPolicyVersion: 1,
  }, f.botActor);
  assert.equal(desktopClaim.execution.id, next.id);
  await f.advance(15_000);
  assert.ok(f.requests.some(req => req.body?.action === 'heartbeat' && req.route.endsWith(first.id)));
  done(session);
  await until(() => first.status === 'succeeded', 'settlement of the original Host epoch');
  await f.advance();
  assert.equal(f.requests.filter(req => req.route === '/executions/claim' && req.body.executorId.startsWith('host-group:')).length, 1);
  assert.equal(session.sent.length, 1);
});

test('names the existing group Cindy task from the first later request with text', async t => {
  const f = await fixture(t);
  const patches = [];
  const titles = createHostAutoTitle({
    getAutoReview: () => null, getMaker: () => null, profileHoldReason: () => null,
    hasEnabledUserMessageHookGhost: () => false, publish: event => patches.push(event),
  });
  installTaskTitleWriter(titles.createdTaskTitleWriter);
  t.after(() => installTaskTitleWriter(undefined));
  await f.send('@Cindy', [f.assistantId]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group Cindy task');
  const first = [...f.executions.values()][0];
  const title = async () => (await f.database.queryOne('SELECT title FROM sessions WHERE id = ?', [session.id])).title;
  assert.match(await title(), /Design review$/);
  done(session);
  await until(() => first.status === 'succeeded', 'the first execution receipt');
  await f.send('@Cindy Check the proposal', [f.assistantId]);
  await f.advance();
  await until(() => patches.some(event => event.sessionId === session.id && event.patch?.title?.endsWith('Check the proposal')), 'the first topic on the reused task');
  assert.match(await title(), /Cindy · Check the proposal$/);
  done(session);
});

test('routes group Cindy into a visible task, and stops only its leased input', async t => {
  const f = await fixture(t);
  f.say(f.guest, 'Background before the owner request');
  await f.send('Cindy, please check this', [f.assistantId]);
  const row = [...f.executions.values()][0];
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group Cindy task');
  assert.match(session.sent[0], /Cindy, please check this/);
  assert.match(session.sent[0], /Background before the owner request/);
  assert.equal(await dbLaneCount(session.id), 0, 'Cindy uses an ordinary task');
  await f.queue().enqueue(session.id, { clientId: 'next-owner-input', text: 'Independent later instruction' });
  await f.act('stop', {});
  await until(() => row.status === 'cancelled', 'the exact cancellation receipt');
  await until(() => session.sent.length === 2, 'the independent input after cancellation');
  assert.equal(session.aborted, 1);
  assert.equal(session.sent.at(-1), 'Independent later instruction');
  done(session);
  assert.equal(f.requests.filter(req => req.body?.action === 'cancel').length, 1);
});

for (const [engine, terminal] of [
  ['Codex', { type: 'done', source: 'codex', data: { cancelled: true, raw: { id: 'turn-1', status: 'interrupted' } } }],
  ['Claude Code', { type: 'done', source: 'claude-code', data: { is_error: true, terminal_reason: 'aborted_streaming' } }],
]) test(`never posts the last message of an interrupted ${engine} turn to the group`, async t => {
  const f = await fixture(t);
  const posted = () => JSON.stringify(f.requests.filter(req => req.body?.action === 'complete').map(req => req.body.content));
  await f.send('Please draft this', [f.assistantId]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group task');
  const first = [...f.executions.values()][0];
  session.emit({ type: 'text', source: terminal.source, data: { text: 'Unapproved draft', isFinal: true } });
  session.emit(terminal);
  await until(() => !['queued', 'running'].includes(first.status), 'the interrupted receipt');
  assert.doesNotMatch(posted(), /Unapproved draft/);
  assert.equal(first.status, 'cancelled');
  await f.send('Try again', [f.assistantId]);
  await f.advance();
  await until(() => session.sent.length === 2, 'the next group input');
  session.emit({ type: 'text', source: terminal.source, data: { text: 'Approved reply', isFinal: true } });
  session.emit({ type: 'done', source: terminal.source, data: { raw: { id: 'turn-2', status: 'completed' } } });
  await until(() => [...f.executions.values()][1]?.status === 'succeeded', 'the next reply receipt');
  assert.match(posted(), /Approved reply/);
  assert.doesNotMatch(posted(), /Unapproved draft/);
});

for (const [name, terminal, status] of [
  ['drops the draft when a stopped turn never reports its end', undefined, 'cancelled'],
  ['keeps a finished reply whose end arrives right after the stop', { type: 'done', source: 'pi', data: { status: 'cancelled', replyDelivered: true } }, 'succeeded'],
]) test(name, async t => {
  const f = await fixture(t);
  await f.send('Please draft this', [f.assistantId]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group task');
  const execution = [...f.executions.values()][0];
  session.emit({ type: 'text', source: 'pi', data: { text: 'Last message', isFinal: true } });
  const abort = session.abort;
  session.abort = async () => {
    await abort();
    if (terminal) void Promise.resolve().then(() => {}).then(() => session.emit(terminal));
  };
  await f.queue().abortSession(session.id);
  await until(() => !['queued', 'running'].includes(execution.status), 'the stopped receipt');
  const posted = JSON.stringify(f.requests.filter(req => req.body?.action === 'complete').map(req => req.body.content));
  assert.equal(execution.status, status);
  assert.equal(posted.includes('Last message'), status === 'succeeded');
});

for (const [name, end, status] of [
  ['posts the finished reply once when the engine rejects the stop', 'reply', 'succeeded'],
  ['cancels once when a second stop succeeds after a rejected one', 'stop', 'cancelled'],
]) test(name, async t => {
  const f = await fixture(t);
  await f.send('Please draft this', [f.assistantId]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group task');
  const execution = [...f.executions.values()][0];
  const requests = action => f.requests.filter(req => req.body?.action === action);
  let running = true;
  let rejected = true;
  session.isTurnRunning = () => running;
  session.wasStopRejected = () => rejected;
  session.abort = async () => { running = false; };
  session.emit({ type: 'text', source: 'claude-code', data: { text: 'Last message', isFinal: true } });
  await assert.rejects(f.queue().abortSession(session.id), /Stop request was rejected/);
  await f.advance();
  assert.equal(requests('cancel').length, 0);
  assert.equal(execution.status, 'running');
  if (end === 'reply') session.emit({ type: 'done', source: 'claude-code', data: { raw: { id: 'turn-1', status: 'completed' } } });
  if (end === 'stop') {
    rejected = false;
    await f.queue().abortSession(session.id);
  }
  await until(() => !['queued', 'running'].includes(execution.status), 'the receipt');
  await f.advance(30_000);
  assert.equal(execution.status, status);
  assert.equal(['complete', 'cancel', 'fail'].flatMap(requests).length, 1);
  assert.equal(JSON.stringify(requests('complete').map(req => req.body.content)).includes('Last message'), end === 'reply');
});

for (const rejectedStop of [0, 1]) for (const rejectedFirst of [true, false]) {
  test(`cancels once when overlapping stops disagree (rejected=${rejectedStop}, first=${rejectedFirst})`, async t => {
    const f = await fixture(t);
    await f.send('Please draft this', [f.assistantId]);
    await f.advance();
    const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group task');
    const execution = [...f.executions.values()][0];
    const attempts = [Promise.withResolvers(), Promise.withResolvers()];
    let calls = 0;
    let running = true;
    session.isTurnRunning = () => running;
    session.abort = async () => attempts[calls++]?.promise;
    session.emit({ type: 'text', source: 'claude-code', data: { text: 'Half a reply', isFinal: true } });
    const stops = [f.queue().abortSession(session.id), f.queue().abortSession(session.id)]
      .map(stop => stop.then(() => 'stopped', () => 'rejected'));
    await until(() => calls === 2, 'both stops reaching the engine');
    const reject = async () => { attempts[rejectedStop].reject(new Error('control rejected')); assert.equal(await stops[rejectedStop], 'rejected'); };
    if (rejectedFirst) await reject();
    running = false;
    attempts[1 - rejectedStop].resolve();
    if (!rejectedFirst) await reject();
    assert.equal(await stops[1 - rejectedStop], 'stopped');
    await until(() => !['queued', 'running'].includes(execution.status), 'the receipt');
    session.emit({ type: 'done', source: 'claude-code', data: { is_error: true, terminal_reason: 'aborted_streaming' } });
    await f.advance();
    assert.equal(execution.status, 'cancelled');
    assert.deepEqual(['complete', 'cancel', 'fail'].map(action => f.requests.filter(req => req.body?.action === action).length), [0, 1, 0]);
  });
}

test('waits for the second stop before settling a turn whose first stop was rejected', async t => {
  const f = await fixture(t);
  await f.send('Please draft this', [f.assistantId]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group task');
  const execution = [...f.executions.values()][0];
  const second = Promise.withResolvers();
  let calls = 0;
  session.isTurnRunning = () => calls === 0;
  session.wasStopRejected = () => true;
  session.abort = async () => { if (++calls === 2) await second.promise; };
  session.emit({ type: 'text', source: 'claude-code', data: { text: 'Finished reply', isFinal: true } });
  await assert.rejects(f.queue().abortSession(session.id), /Stop request was rejected/);
  const stopping = Promise.resolve(f.queue().stop(session.id)).then(() => {}, () => {});
  await until(() => calls === 2, 'the second stop reaching the engine');
  for (let i = 0; i < 4; i += 1) await f.advance();
  assert.equal(execution.status, 'running');
  second.resolve();
  await stopping;
  await f.advance();
  assert.equal(execution.status, 'running');
  session.emit({ type: 'done', source: 'claude-code', data: { raw: { id: 'turn-1', status: 'completed' } } });
  await until(() => !['queued', 'running'].includes(execution.status), 'the receipt');
  assert.equal(execution.status, 'succeeded');
  assert.equal(f.requests.filter(req => req.body?.action === 'cancel').length, 0);
});

test('stays cancelled when another stop loses its authority after the first one succeeded', async t => {
  const f = await fixture(t);
  await f.send('Please draft this', [f.assistantId]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group task');
  const execution = [...f.executions.values()][0];
  let running = true;
  let late;
  let succeeded = false;
  let revoked = false;
  session.isTurnRunning = () => running;
  session.abort = async () => { running = false; };
  session.emit({ type: 'text', source: 'claude-code', data: { text: 'Half a reply', isFinal: true } });
  const push = f.emitted.push;
  f.emitted.push = event => {
    if (event.type === 'turn_stopped' && !succeeded) {
      succeeded = true;
      late = f.queue().abortSession(session.id, () => { if (revoked) throw new Error('revoked'); })
        .then(() => 'stopped', error => error.message);
    } else if (event.type === 'turn_stop_requested' && succeeded) revoked = true;
    return push.call(f.emitted, event);
  };
  await f.queue().abortSession(session.id);
  await until(() => !['queued', 'running'].includes(execution.status), 'the receipt');
  assert.equal(await late, 'revoked');
  assert.equal(execution.status, 'cancelled');
  assert.equal(f.requests.filter(req => req.body?.action === 'complete').length, 0);
});

test('claims busy group Cindy requests across same-group thread and another group when /executions omits conversation_id', async t => {
  const f = await fixture(t, { extraRooms: 1 });
  const otherRoom = f.rooms[1];
  const root = f.say(f.human, 'Main group long work for Cindy');
  const first = f.enqueue(root, { bot_id: f.assistantId });
  await f.advance();
  const mainSession = await until(() => f.maker().listActiveSessions().find(routeActor), 'the running group Cindy main turn');
  assert.equal(first.status, 'running');

  const inThread = f.enqueue(f.say(f.human, 'Thread follow-up for Cindy', { threadRootId: root.id }), { bot_id: f.assistantId });
  const inOtherRoom = f.enqueue(f.say(f.human, 'Another group request for Cindy', { conversationId: otherRoom.id }), { bot_id: f.assistantId });
  await f.advance();
  await until(() => inThread.status === 'running' && inOtherRoom.status === 'running', 'both concurrent group Cindy claims');
  assert.equal(first.status, 'running');
  assert.ok(f.requests.some(req => req.route === '/executions/claim' && req.body?.executionId === inThread.id));
  assert.ok(f.requests.some(req => req.route === '/executions/claim' && req.body?.executionId === inOtherRoom.id));
  const sessions = await until(() => {
    const active = f.maker().listActiveSessions().filter(routeActor);
    return active.length === 3 && active.includes(mainSession) ? active : undefined;
  }, 'all three concurrently dispatched group Cindy turns');
  for (const session of sessions) done(session);
  await until(() => [first, inThread, inOtherRoom].every(row => row.status === 'succeeded'), 'all three group Cindy settlements');
});

test('denies revoked group tools and keeps failures and continue in the same group', async t => {
  const f = await fixture(t);
  const row = f.enqueue(f.say(f.human, 'A task with owner tools'));
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'a running owner tool grant');
  const clientId = f.queue().activeGroupInput(session.id);
  const proof = await f.tools.authorizeOwnerAction(session.id, clientId);
  proof.assertCurrent();
  f.members.find(member => member.id === f.botActor).accessRevision = 2;
  await assert.rejects(f.tools.authorizeOwnerAction(session.id, clientId), { code: 'GROUP_AUTHORIZATION_REQUIRED' });
  session.emit({ type: 'error', data: { message: 'Fixture model failure' } });
  await until(() => row.status === 'failed', 'the failed execution receipt');
  const group = (await f.get()).blocks[0].data;
  assert.equal(group.round.canContinue, true);
  assert.ok(group.executionFailures.some(failure => failure.executionId === row.id));
  await f.act('continue', {});
  assert.equal([...f.executions.values()].at(-1).source_message_id, row.source_message_id);
});

test('reports cloud-group on denied assistant handoffs to a companion in an owner lane', async t => {
  const f = await fixture(t, { privateGroup: true });
  const assistant = f.actors.find(actor => actor.id === f.assistantId);
  const message = f.say(assistant, '@Cloud buddy review the proposal', {
    origin: 'bot', actingFor: { actorId: f.human.id, name: f.human.name },
  });
  f.enqueue(message, { requester_id: f.human.id, access_mode: 'owner' });
  await f.advance();
  const source = await until(() => f.maker().listActiveSessions().find(routeActor), 'the companion handoff');
  for (const target of [{ title: 'Review' }, { target_session_id: randomUUID() }]) {
    const result = await f.sendToSession(source.id, { ...target, message: 'Review the proposal' });
    assert.equal(result.errorCode, 'TASK_ACTION_AUTHORIZATION_REQUIRED', JSON.stringify(result));
    assert.match(result.data.hint, /External surface "cloud-group"/);
  }
  done(source);
});

async function startDetachedReview(t, f) {
  const row = f.enqueue(f.say(f.human, 'Make a separate task for the review'));
  await f.advance();
  const source = await until(() => f.maker().listActiveSessions().find(routeActor), 'asking the model for a task');
  const startup = Promise.withResolvers();
  const allowStart = Promise.withResolvers();
  const maker = f.maker();
  const createSession = maker.createSession.bind(maker);
  t.mock.method(maker, 'createSession', async opts => {
    startup.resolve();
    await allowStart.promise;
    return createSession(opts);
  });
  let delivered = false;
  const pending = f.sendToSession(source.id, { title: 'Review the proposal', message: 'Review the proposal from the group' })
    .then(result => { delivered = true; return result; });
  try {
    await startup.promise;
    for (let i = 0; i < 100; i++) await tick();
    assert.equal(delivered, false, 'the group tool must keep its grant until the cold child starts');
    assert.equal(f.requests.some(req => req.body?.operationId?.startsWith('task-card:')), false);
  } finally {
    allowStart.resolve();
  }
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  const target = maker.getSession(result.target_session_id);
  assert.match(target?.sent[0], /Review the proposal from the group/);
  assert.equal((await f.database.queryOne("SELECT count(*) AS count FROM messages WHERE session_id = ? AND role = 'user'", [target.id])).count, 1);
  done(source, 'Created the review task');
  await until(() => row.status === 'succeeded', 'the initiating group reply');
  const cardMessage = await until(() => f.messages.find(message => message.content.some(block => readBotGroupLiveTaskCard(block)?.taskId === target.id)), 'task entry attached to the reply');
  assert.equal(cardMessage.authorId, f.botActor);
  assert.equal(cardMessage.content.some(block => block.type === 'text' && block.text === 'Created the review task'), true);
  assert.equal(f.requests.some(request => request.method === 'POST' && request.body?.operationId?.startsWith('task-card:')), false);
  assert.equal(f.queue().activeGroupInput(target.id), undefined);
  const hidden = await f.sendToSession(target.id, { target_session_id: source.id, message: 'Return directly to the group lane' });
  assert.equal(hidden.ok, false);
  assert.equal(source.sent.length, 1);
  return target;
}

test('runs an authorized group handoff and retries task card updates after the last lease ends', async t => {
  const f = await fixture(t);
  const emptyProfileReads = f.profileGenerationReads();
  await f.advance(15_000);
  assert.equal(f.profileGenerationReads(), emptyProfileReads, 'a confirmed empty card store does not start a timer');
  const target = await startDetachedReview(t, f);
  const createdByRow = f.sqlite.prepare('SELECT created_by_session FROM sessions WHERE id = ?').get(target.id);
  assert.equal(typeof createdByRow?.created_by_session, 'string', 'the new group task persists its creator provenance');
  const createdBySession = JSON.parse(createdByRow.created_by_session);
  assert.equal(createdBySession.botId, 'cloud-buddy');
  assert.equal(createdBySession.groupName, f.scope.name);
  assert.equal(Object.hasOwn(createdBySession, 'groupId'), false);
  const posts = () => f.requests.filter(req => req.body?.operationId?.startsWith('task-reply:'));
  const edits = () => f.requests.filter(req => req.method === 'PATCH' && req.body?.operationId?.startsWith('task-card:'));
  await f.advance(1_000);
  f.waiting.add(target.id);
  f.stopExecution();
  f.refreshExecution({ failRegistration: true });
  await until(() => f.executionReady(), 'replacement group executor');
  const cardWarnings = () => f.failures.filter(failure => failure.fields?.phase === 'task cards')
    .map(warning => warning.fields.code);
  assert.deepEqual(cardWarnings(), ['REQUEST_TIMEOUT']);
  await f.advance(1_000);
  f.loss('profile-generation', 3);
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.advance(15_000);
    assert.equal(edits().length, 0);
  }
  await f.advance(15_000);
  const waiting = await until(() => edits()[0], 'the detached task waiting for input');
  assert.equal(waiting.body.content.map(readBotGroupLiveTaskCard).find(Boolean)?.state, 'waiting');
  assert.equal(waiting.body.content.some(block => block.type === 'text' && block.text === 'Created the review task'), true);
  assert.deepEqual(cardWarnings(), ['REQUEST_TIMEOUT', 'REQUEST_TIMEOUT', 'REQUEST_TIMEOUT']);
  f.waiting.delete(target.id);
  f.loss('task-reply');
  f.loss('task-card-edit');
  done(target, 'Review complete');
  await until(() => posts().length === 1 && edits().length === 2, 'the failed post receipt and edit');
  await f.advance();
  await f.advance(30_000);
  await until(() => posts().length === 2 && edits().length === 3, 'the detached card retries');
  assert.deepEqual(posts()[1].body, posts()[0].body);
  assert.deepEqual(edits()[2].body, edits()[1].body);
  assert.equal(f.messages.filter(message => message.content.some(block => block.text === 'Review complete')).length, 1);
  const messageId = posts()[1].body.threadRootId;
  const cardMessage = f.messages.find(message => message.id === messageId);
  assert.deepEqual(cardMessage.content, edits()[2].body.content);
  assert.equal(cardMessage.content.map(readBotGroupLiveTaskCard).find(Boolean)?.state, 'idle');
  assert.equal(cardMessage.content.some(block => block.type === 'text' && block.text === 'Created the review task'), true);

  f.invalidateProfileGeneration();
  await f.advance(15_000);
  const retiredProfileReads = f.profileGenerationReads();
  await f.advance(15_000);
  assert.equal(f.profileGenerationReads(), retiredProfileReads, 'a stale executor stops checking cards');
});

test('keeps direct turns private between group dispatch and a card thread follow-up', async t => {
  const f = await fixture(t);
  const target = await startDetachedReview(t, f);
  const root = f.messages.find(message => message.content.some(block => readBotGroupLiveTaskCard(block)?.taskId === target.id));
  const summary = () => root.content.map(readBotGroupLiveTaskCard).find(Boolean)?.summary;
  const replies = () => f.requests.filter(req => req.body?.operationId?.startsWith('task-reply:'));
  done(target, 'MARKER_GROUP_DISPATCH');
  await until(() => replies().length === 1 && summary() === 'MARKER_GROUP_DISPATCH', 'the group dispatch');
  assert.equal(replies()[0].body.threadRootId, root.id);
  await f.queue().enqueue(target.id, { clientId: 'direct-input', text: 'Independent later instruction' });
  await until(() => target.sent.length === 2, 'the direct task input');
  done(target, 'MARKER_DIRECT_PRIVATE');
  await until(() => f.queue().acceptedInputProvenance(target.id) === null, 'the private turn ending');
  await f.advance(15_000);
  assert.equal(summary(), 'MARKER_GROUP_DISPATCH');
  assert.equal(JSON.stringify(f.requests).includes('MARKER_DIRECT_PRIVATE'), false);
  const question = f.say(f.human, 'Follow up on this review', { threadRootId: root.id });
  const follow = f.enqueue(question);
  await f.advance();
  await until(() => target.sent.length === 3, 'the thread input');
  done(target, 'MARKER_THREAD_FOLLOWUP');
  await until(() => follow.status === 'succeeded' && summary() === 'MARKER_THREAD_FOLLOWUP', 'the thread reply');
  assert.equal(replies().length, 1);
  assert.equal(follow.source_message_id, question.id);
  const completions = f.requests.filter(req => req.body?.action === 'complete' && req.route.endsWith('/' + follow.id));
  assert.equal(completions.length, 1);
  assert.equal(completions[0].body.content.some(block => block.text === 'MARKER_THREAD_FOLLOWUP'), true);
  assert.equal(f.messages.filter(message => message.content.some(block => block.text === 'MARKER_THREAD_FOLLOWUP')).length, 1);
  await f.restart();
  await f.advance(60_000);
  const store = chatServerTaskCards('https://chat.test', f.human.id, () => true);
  const card = Object.values(store.read()).find(entry => entry.taskId === target.id);
  assert.equal(card?.lastLine, 'MARKER_THREAD_FOLLOWUP');
  assert.equal(card.outbox?.length ?? 0, 0);
  assert.equal(JSON.stringify(card).includes('MARKER_DIRECT_PRIVATE'), false);
  assert.equal(JSON.stringify(f.requests).includes('MARKER_DIRECT_PRIVATE'), false);
  assert.equal(replies().length, 1);
});

test('recovers the queued task card refresh after a terminal overlaps the Host timer', async t => {
  const f = await fixture(t);
  const target = await startDetachedReview(t, f);
  await f.advance(1_000);
  const gate = f.pauseCardActivity(target.id);
  await f.advance(15_000);
  await gate.entered.promise;

  const replies = () => f.requests.filter(req => req.body?.operationId?.startsWith('task-reply:'));
  const cardStore = chatServerTaskCards('https://chat.test', f.human.id, () => true);
  done(target, 'Review complete');
  const operation = await until(() => Object.values(cardStore.read()).find(card => card.taskId === target.id)?.outbox?.[0]?.op,
    'the task reply to be saved during the first pass');
  f.loss('profile-generation', 2);
  gate.resume.resolve();
  await tick();
  assert.equal(replies().length, 0);
  assert.deepEqual(f.failures.filter(failure => failure.fields?.phase === 'task cards').map(failure => failure.fields.code),
    ['REQUEST_TIMEOUT']);

  await f.advance(15_000);
  await until(() => replies().some(req => req.body.operationId === operation), 'the saved task reply on the next tick');
  await until(() => f.messages.some(message => message.content.map(readBotGroupLiveTaskCard).find(Boolean)?.state === 'idle'), 'the idle task card');

  const disposedRead = f.pauseCardActivity(target.id);
  f.waiting.add(target.id);
  await f.advance(60_000);
  await disposedRead.entered.promise;
  f.stopExecution();
  const before = f.requests.length;
  disposedRead.resume.resolve();
  await tick();
  await f.advance(60_000);
  assert.equal(f.requests.length, before);
  assert.deepEqual(replies().map(req => req.body.operationId), [operation]);
  assert.equal(f.messages.filter(message => message.content.some(block => block.text === 'Review complete')).length, 1);
});

test('reports a stopped group handoff as undelivered when the child has not recorded its input', async t => {
  const f = await fixture(t);
  f.enqueue(f.say(f.human, 'Make a separate task for the review'));
  await f.advance();
  const source = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group opener');
  const startup = Promise.withResolvers();
  const allowStart = Promise.withResolvers();
  const maker = f.maker();
  const createSession = maker.createSession.bind(maker);
  t.mock.method(maker, 'createSession', async opts => {
    startup.resolve(opts.id);
    await allowStart.promise;
    return createSession(opts);
  });
  const pending = f.sendToSession(source.id, { title: 'Review', message: 'Review the proposal' });
  const childId = await startup.promise;
  try {
    await f.act('stop', {});
    await until(() => !f.queue().activeGroupInput(source.id), 'release of the stopped group grant');
  } finally {
    allowStart.resolve();
  }
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.errorCode, 'CREATED_NOT_DELIVERED');
  assert.equal(result.data.target_session_id, childId);
  assert.equal((await f.database.queryOne("SELECT count(*) AS count FROM messages WHERE session_id = ? AND role = 'user'", [childId])).count, 0);
  assert.equal(f.requests.some(req => req.body?.operationId?.startsWith('task-card:')), false);
});

test('reports the recorded first group input when the provider refuses dispatch', async t => {
  const f = await fixture(t);
  const row = f.enqueue(f.say(f.human, 'Open a review task'));
  await f.advance();
  const opener = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group opener');
  const maker = f.maker();
  const createSession = maker.createSession.bind(maker);
  let child;
  let attempts = 0;
  const childIds = [];
  t.mock.method(maker, 'createSession', async options => {
    child = await createSession(options);
    childIds.push(child.id);
    t.mock.method(child, 'send', async (_message, hooks = {}) => {
      attempts++;
      hooks.onTurnReserved?.(++child.generation);
      await hooks.beforeProviderStart?.();
      await hooks.onAccepted?.(hooks.signal);
      await hooks.resolveAutoReviewUserIntent?.();
      hooks.onDispatching?.();
      return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    });
    return child;
  });
  f.loss('complete');
  let receipt;
  const pending = f.sendToSession(opener.id, { title: 'Review', message: 'Check the change' })
    .then(value => { receipt = value; return value; });
  await until(() => receipt, 'a definitive handoff result without advancing delivery timers');
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.errorCode, 'CREATED_NOT_DELIVERED');
  assert.match(result.data.hint, /input was recorded.*model did not receive/i);
  assert.equal(result.data.target_session_id, child.id);
  const completions = () => f.requests.filter(req => req.method === 'POST' && req.body?.action === 'complete');
  done(opener, 'The review input was recorded');
  await until(() => completions().length === 1, 'the first completion with a lost receipt');
  await until(() => row.status === 'succeeded', 'the opener settling');
  await f.advance(15_000);
  await until(() => completions().length === 2, 'the replay with the original completion operation');
  assert.deepEqual(completions()[1].body, completions()[0].body);
  assert.equal(f.messages.filter(message => message.content.some(block => readBotGroupLiveTaskCard(block)?.taskId === child.id)).length, 1);
  assert.deepEqual(childIds, [child.id]);
  assert.equal(attempts, 1);
  assert.equal(child.sent.length, 0);
  assert.equal((await f.database.queryOne("SELECT count(*) AS count FROM messages WHERE session_id = ? AND role = 'user'", [child.id])).count, 1);
});

for (const silent of [false, true]) {
  test(`returns a child task result after the group lease ends (silent=${silent})`, async t => {
    const f = await fixture(t);
    await f.send('Cindy, ask a task to check the proposal', [f.assistantId]);
    const row = [...f.executions.values()][0];
    await f.advance();
    const opener = await until(() => f.maker().listActiveSessions().find(routeActor), 'the group Cindy opener');
    f.loss('complete');
    const result = await f.sendToSession(opener.id, { title: 'Check the proposal', message: 'Check the proposal and send the result back to me', silent });
    assert.equal(result.ok, true, JSON.stringify(result));
    const child = await until(() => {
      const live = f.maker().getSession(result.target_session_id);
      return live?.sent.length && live;
    }, 'the child task');
    const completions = () => f.requests.filter(req => req.method === 'POST' && req.body?.action === 'complete');
    done(opener, 'I opened a review task');
    await until(() => completions().length === 1, 'the completion write without a receipt');
    await until(() => row.status === 'succeeded', 'the opener settling its original group execution');
    await f.advance(15_000);
    await until(() => completions().length === 2, 'the replayed completion receipt');
    assert.equal(f.queue().activeGroupInput(opener.id), undefined);
    assert.equal(f.queue().activeGroupInput(child.id), undefined);
    const refused = await f.sendToSession(child.id, { target_session_id: randomUUID(), message: 'Redirect the result' });
    assert.equal(refused.errorCode, 'UNSUPPORTED_CAPABILITY');
    const returned = await f.sendToSession(child.id, { target_session_id: opener.id, message: 'The proposal is ready' });
    assert.equal(returned.ok, true, JSON.stringify(returned));
    await until(() => opener.sent.length === 2, 'the opener accepting the child reply');
    assert.match(opener.sent[1], /The proposal is ready/);
    assert.equal(f.queue().acceptedInputProvenance(opener.id)?.delegatedRequest?.delegatedText, undefined);
    done(opener, 'The review passed');
    done(child, 'Sent to the opener');
    await until(() => f.queue().acceptedInputProvenance(opener.id) === null, 'the opener recording the answer');
    await f.advance(15_000);
    assert.deepEqual(completions()[1].body, completions()[0].body);
    if (silent) {
      assert.equal(f.requests.some(req => req.body?.operationId?.startsWith('task-result:')), false);
      assert.equal(completions()[0].body.content.some(block => readBotGroupLiveTaskCard(block)), false);
      return;
    }
    const answer = await until(() => f.requests.find(req => req.body?.operationId?.startsWith('task-result:')), 'the quoted answer to the group');
    assert.equal(answer.actorId, f.assistantId);
    assert.deepEqual(answer.body.mentions, [f.human.id]);
    assert.equal(answer.body.content[0].namespace, 'cindy.quote');
    assert.equal(answer.body.content.at(-1).text, 'The review passed');
    assert.equal(f.messages.filter(message => message.content.some(block => block.text === 'The review passed')).length, 1);
    const returns = f.requests.filter(req => /^task-(reply|result):/.test(req.body?.operationId));
    assert.deepEqual(returns.flatMap(req => req.body.mentions), [f.human.id]);
  });
}

for (const finishOrder of ['opener-first', 'child-first']) {
  test(`posts only the opener summary into a topic thread when a background task returns (${finishOrder})`, async t => {
    const f = await fixture(t);
    const root = f.say(f.human, 'Topic root');
    const source = f.say(f.human, 'Cindy, open a background task and report back', { threadRootId: root.id });
    const row = f.enqueue(source, { bot_id: f.assistantId });
    await f.advance();
    const opener = await until(() => f.maker().listActiveSessions().find(routeActor), 'the topic group Cindy opener');
    const opened = await f.sendToSession(opener.id, { title: 'Fix bug', message: 'Investigate and send the result back to me' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const child = await until(() => {
      const live = f.maker().getSession(opened.target_session_id);
      return live?.sent.length && live;
    }, 'the background child task');
    done(opener, 'Started the background fix task');
    await until(() => row.status === 'succeeded', 'the opener settling its opening turn');
    const returned = await f.sendToSession(child.id, { target_session_id: opener.id, message: 'Detailed findings and verification table' });
    assert.equal(returned.ok, true, JSON.stringify(returned));
    await until(() => opener.sent.length === 2, 'the opener receiving the child report');
    if (finishOrder === 'opener-first') {
      done(opener, 'Task completed concise summary');
      await until(() => f.requests.some(req => req.body?.operationId?.startsWith('task-result:')), 'the opener summary posted to the topic thread');
      done(child, 'Full detailed report with tables');
    } else {
      done(child, 'Full detailed report with tables');
      await f.advance(5_000);
      done(opener, 'Task completed concise summary');
      await until(() => f.requests.some(req => req.body?.operationId?.startsWith('task-result:')), 'the opener summary posted to the topic thread');
    }
    await f.advance(15_000);
    const threadReturns = f.requests.filter(req => /^task-(reply|result):/.test(req.body?.operationId));
    assert.equal(threadReturns.length, 1, JSON.stringify(threadReturns.map(req => req.body)));
    assert.match(threadReturns[0].body.operationId, /^task-result:/);
    assert.equal(threadReturns[0].body.threadRootId, root.id);
    assert.deepEqual(threadReturns[0].body.mentions, [f.human.id]);
    assert.equal(threadReturns[0].body.content[0].namespace, 'cindy.quote');
    assert.equal(threadReturns[0].body.content.at(-1).text, 'Task completed concise summary');
  });
}

test('Host companion startup confines read-only guest attachments to the current group', async t => {
  const f = await fixture(t);
  const ownerRoot = ownerScopedUserDataPath();
  const workingDir = path.join(ownerRoot, 'test-project');
  mkdirSync(workingDir, { recursive: true });
  const id = randomUUID();
  await f.database.drizzle.insert(sessions).values({
    id, source: 'bot', workingDir, projectDir: workingDir, createdAt: t0, updatedAt: t0,
  }).run();
  await f.database.drizzle.insert(botSessionLinks).values({
    id: randomUUID(), sessionId: id, botId: f.actor.externalId, role: 'group', createdAt: t0,
    routeKey: chatGroupLaneRouteKey(f.scope.id, { mode: 'tools', revision: 1, guestPolicy: 'ro' }),
  }).run();
  const companion = createHostCompanionStart({
    getMaker: () => f.maker(), memoryIndex: async () => '', getUserName: () => 'Fixture',
    providers: () => [], managedSkills: async () => [], builtinNames: () => new Set(),
    customServers: async () => [], authority: () => true, groupLaneAdmission: () => () => {},
    reconcile: async () => assert.fail('Group startup must use its own admission'),
  });
  const opts = { id, agentKind: 'cc', workingDir, model: 'stored-model', extraDirs: [ownerRoot], writableDirs: [ownerRoot] };
  const admission = await companion.prepare(id, opts);
  assert.ok(admission);
  await companion.hydrate(id, opts, admission);
  assert.equal(opts.readOnlyTools, true);
  assert.deepEqual(opts.writableDirs, []);

  const groupDir = botGroupAttachmentsPath(ownerRoot, f.scope.id);
  const otherDir = botGroupAttachmentsPath(ownerRoot, randomUUID());
  assert.deepEqual(opts.extraDirs, [groupDir]);
  mkdirSync(otherDir, { recursive: true });
  const groupFile = path.join(groupDir, 'group.txt');
  const otherFile = path.join(otherDir, 'private.txt');
  writeFileSync(groupFile, 'current group attachment');
  writeFileSync(otherFile, 'another group attachment');

  const grants = await buildReviewReadGrants(workingDir, opts.extraDirs);
  const content = await confineReadOnlyMessageContent([
    { type: 'file', path: groupFile },
    { type: 'file', path: otherFile },
  ], workingDir, grants);
  assert.deepEqual(content.filter(block => block.type === 'file').map(block => block.path), [realpathSync(groupFile)]);
  assert.match(content[1].text, /1 attachment\(s\) omitted/);
});

test('keeps a live group receipt and chat-only permissions across a context rebuild', async t => {
  const resume = Promise.withResolvers();
  let claimed = false;
  const f = await fixture(t, { recovery: (ports, maker) => ({
    prepareUnhealthySession: async () => undefined,
    prepareNativeSessionRecovery: async () => undefined,
    cancelRecovery() {},
    claim: (_id, _turn, overflow) => overflow ? 'claimed' : 'idle',
    async tryRecover(id) {
      claimed = true;
      await resume.promise;
      await maker.closeSession(id);
      const result = await ports.replay(id, 'Rebuilt the exact group turn', {
        agentKind: 'claude-code', model: 'stored-model', providerId: 'xd',
      });
      return result.accepted;
    },
  }) });
  t.after(() => resume.resolve());
  const row = f.enqueue(f.say(f.guest, 'Explain this in the group'));
  await f.advance();
  const first = await until(() => f.maker().listActiveSessions().find(routeActor), 'the first attempt');
  first.emit({ type: 'error', data: { message: 'context overflow', reason: CONTEXT_OVERFLOW_REASON } });
  await until(() => claimed, 'the context recovery claiming the terminal');
  assert.equal(row.status, 'running', 'the recovery still owns the original server lease');
  resume.resolve();
  const second = await until(() => f.maker().listActiveSessions().find(candidate => candidate !== first && routeActor(candidate)), 'the context recovery attempt');
  assert.equal(second.sendOptions[0].toolsDisabled, true);
  done(second, 'Answered with the rebuilt context');
  await until(() => row.status === 'succeeded', 'the original group lease receiving its reply');
  assert.deepEqual(f.requests.flatMap(request => ['fail', 'complete'].includes(request.body?.action) ? [request.body.action] : []), ['complete']);
});

test('settles an unsupported ACP guest turn with a chat-only notice and clears the queue', async t => {
  const f = await fixture(t);
  const maker = f.maker();
  const createSession = maker.createSession.bind(maker);
  let session;
  t.mock.method(maker, 'createSession', async options => {
    session = await createSession({ ...options, agentKind: 'acp' });
    return session;
  });
  const row = f.enqueue(f.say(f.guest, 'Explain this in the group'));
  await f.advance();
  await until(() => session && (f.queue().projection(session.id).error || row.status !== 'running' || session.sent.length), 'the guest dispatch result');
  assert.equal(session.agentKind, 'acp');
  assert.equal(session.sent.length, 0);
  await until(() => row.status === 'succeeded', 'completion after the capability rejection');
  assert.equal(f.requests.filter(r => r.body?.operationId === `capability:${row.id}:${row.epoch}:CHAT_ONLY_ENGINE_UNSUPPORTED`).length, 1);
  assert.equal(f.queue().projection(session.id).pendingQueue.length, 0);
});

test('joins a new cloud buddy to an existing lane room and keeps guest requests chat-only', async t => {
  const f = await fixture(t);
  const second = f.members.splice(f.members.findIndex(member => member.id === f.peerActor), 1)[0];
  const first = f.enqueue(f.say(f.human, 'Start an ordinary group lane'));
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'first companion lane');
  done(session);
  await until(() => first.status === 'succeeded', 'first lane settling');
  f.members.push(second);
  second.homeDeviceId = hostId;
  f.move(f.peerActor, hostId);
  f.enqueue(f.say(f.guest, 'Please explain without using a tool'), { bot_id: f.peerActor });
  await f.advance();
  await f.advance();
  const other = await until(() => f.maker().listActiveSessions().find(candidate => candidate !== session && routeActor(candidate)), 'new group member lane');
  assert.match(other.sent[0], /Please explain without using a tool/);
  assert.equal(other.sendOptions[0].toolsDisabled, true);
  assert.equal(await dbLaneCount(other.id), 1);
  const membership = await getCurrentDbClientSnapshot().client.queryOne(
    'SELECT bot_id FROM bot_group_members WHERE group_id = ? AND bot_id = ?', [f.scope.id, second.externalId],
  );
  assert.equal(membership?.bot_id, second.externalId);
  await assert.rejects(f.tools.authorizeOwnerAction(other.id, f.queue().activeGroupInput(other.id)), { code: 'GROUP_AUTHORIZATION_REQUIRED' });
});

test('restarts away from an orphaned local lease and accepts the new server epoch', async t => {
  const f = await fixture(t);
  const row = f.enqueue(f.say(f.human, 'Continue after the server expires my old lease'));
  await f.advance();
  const original = await until(() => f.maker().listActiveSessions().find(routeActor), 'old Host input');
  await f.restart();
  await f.advance(500);
  assert.deepEqual(f.maker().listActiveSessions(), [], 'a running server epoch does not restore old local work');
  assert.equal(row.status, 'running');
  row.status = 'queued';
  row.epoch++;
  f.notice([row]);
  await f.advance();
  const restored = await until(() => f.maker().listActiveSessions().find(routeActor), 'the new server epoch reaching the vendor');
  assert.equal(original.sent.length, 1);
  assert.equal(restored.sent.length, 1);
  done(restored);
  await until(() => row.status === 'succeeded', 'settlement under the new epoch');
  const results = f.requests.filter(request => request.body?.action === 'complete');
  assert.deepEqual(results.map(request => request.body.epoch), [2]);
});

test('rechecks the signed-in mask in own mode and all masks in any mode', async () => {
  const [room, self, other, bot] = Array.from({ length: 4 }, () => randomUUID());
  const renewals = [];
  const snapshot = Promise.withResolvers();
  let live = true;
  const core = createChatExecutionCore({
    current: () => live, selfId: self, actors: [{ id: bot, kind: 'bot' }],
    localBot: () => ({ id: 'host-companion', displayName: 'Cloud buddy', status: 'active' }),
    mayRunClaimedActor: () => true, runtime: {}, projection: {}, readSnapshot: () => snapshot.promise,
    request: async (route, _method, body) => {
      if (body?.action === 'heartbeat') renewals.push(route.split('/').at(-1));
      return [];
    },
  });
  try {
    const ids = [self, other, null].map(maskOwner => {
      const execution = { id: randomUUID(), bot_id: bot, conversation_id: room, source_message_id: randomUUID(),
        context_seq: '1', status: 'running', access_revision: 1, access_mode: 'chat', epoch: 1, mask_owner_id: maskOwner };
      core.acceptClaim(execution);
      return execution.id;
    });
    core.checkRoomLeases(room, 'own');
    await tick();
    assert.deepEqual(renewals.splice(0), ids.slice(0, 1));
    core.checkRoomLeases(room, 'any');
    await tick();
    assert.deepEqual(renewals, ids.slice(0, 2));
  } finally { live = false; core.dispose(); snapshot.resolve({ room: { id: room, kind: 'group' }, members: [] }); }
});

test('creates a shared division card, starts it, and advances the next step on continue', async t => {
  const f = await fixture(t);
  await f.send('Draft a proposal and have it reviewed', [], true);
  const plan = await until(() => f.plans[0], 'the proposed plan card');
  await f.act('plan-start', { planId: plan.id });
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the plan’s first Host turn').catch(error => {
    throw new Error(`${error.message}: ${JSON.stringify({ failures: f.failures, routes: f.requests.map(req => [req.method, req.route, req.body?.action]) })}`);
  });
  done(session, 'Proposal drafted');
  await until(() => plan.status === 'waiting', 'the first plan step settling');
  const group = (await f.get()).blocks[0].data;
  assert.equal(group.openPlan.currentStep, 0);
  await f.act('plan-continue', { planId: plan.id });
  assert.equal(plan.current_step, 1);
  assert.equal([...f.executions.values()].at(-1).bot_id, f.peerActor);
});

test('automatically hands off Host → Desktop → Host after failed plan reads and writes', async t => {
  const f = await fixture(t, { crossDevicePlan: true });
  await f.send('Draft and hand off the review', [], true);
  const plan = await until(() => f.plans[0], 'the proposed division card');
  await f.act('plan-auto-continue', { planId: plan.id, autoContinue: true, expectedPlanRevision: plan.revision });
  await f.act('plan-start', { planId: plan.id });
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the first step');
  done(session, 'Drafted');
  await until(() => plan.current_step === 1, 'automatic hand-off to the reviewer');
  const desktop = await f.chat('/executions/claim', null, 'POST', { operationId: randomUUID(), executorId: 'desktop-fixture' }, f.peerActor);
  assert.equal(desktop.execution.plan_step, 1);
  const scope = `conversation:${f.scope.id}`;
  await f.advance(1_000);
  assert.ok(f.sockets[0].sent.some(message => message.type === 'subscribe' && message.scope === scope));
  assert.ok(!f.sockets[0].sent.some(message => message.type === 'unsubscribe' && message.scope === scope));
  await f.restart();
  await until(() => f.sockets[1]?.sent.some(message => message.type === 'subscribe' && message.scope.startsWith('actor:')), 'the restarted account feed');
  await f.advance(1_000);
  await until(() => f.sockets[1]?.sent.some(message => message.type === 'subscribe' && message.scope === scope), 'the plan watch after restart');
  await f.chat(`/conversations/${f.scope.id}/executions/${desktop.execution.id}`, null, 'POST', {
    operationId: randomUUID(), executorId: 'desktop-fixture', action: 'complete', epoch: desktop.execution.epoch,
    content: [{ type: 'text', text: 'Desktop review complete' }],
  }, f.peerActor);
  const reads = () => f.requests.filter(request => request.route === `/conversations/${f.scope.id}/plans`).length;
  const continuations = () => f.requests.filter(request => request.body?.action === 'continue');
  const priorReads = reads();
  f.loss('plan-read');
  f.loss('plan-continue');
  f.loss('plan-continue-receipt');
  f.push(f.sockets[1], f.scope.id, [{ type: 'plan.changed', entityId: plan.id }]);
  await until(() => reads() > priorReads, 'the plan check that times out');
  await tick();
  await f.advance(1_000);
  assert.equal(reads(), priorReads + 1, 'the read does not bypass its backoff');
  await f.advance(1_500);
  await until(() => continuations().length === 2, 'the next step write that times out before applying');
  await tick();
  assert.equal(plan.status, 'waiting');
  await f.advance(4_500);
  await until(() => plan.current_step === 2, 'automatic hand-off back to the Host');
  await f.advance(1_000);
  const third = await until(() => f.maker().listActiveSessions().find(routeActor), 'the third step on the restarted Host');
  done(third, 'Applied the review');
  await until(() => plan.status === 'done', 'the completed plan');
  for (let i = 0; i < 12; i++) await f.advance(1_000);
  assert.equal(continuations().length, 3);
  assert.deepEqual(continuations()[2].body, continuations()[1].body);
  assert.equal([...f.executions.values()].filter(row => row.plan_id === plan.id && row.plan_step === 2).length, 1);
  assert.ok(f.sockets[1].sent.some(message => message.type === 'unsubscribe' && message.scope === scope));
});

test('proves a waiting successor uses the same active lane across a Host restart', async t => {
  const f = await fixture(t, { crossDevicePlan: true, loopback: true });
  await f.send('Prepare, review, then revise the proposal', [], true);
  const plan = await until(() => f.plans[0], 'the division card');
  await f.act('plan-auto-continue', { planId: plan.id, autoContinue: true, expectedPlanRevision: plan.revision });
  await f.act('plan-start', { planId: plan.id });
  await f.advance();
  const first = await until(() => f.maker().listActiveSessions().find(routeActor), 'the original bot session');
  const firstRun = [...f.executions.values()].find(row => row.plan_id === plan.id && row.plan_step === 0);
  const original = { deviceId: hostId, botId: f.actor.externalId, sessionId: first.id,
    access: { mode: firstRun.access_mode, revision: firstRun.access_revision } };
  const laneRows = () => f.sqlite.prepare('SELECT bot_id, route_key, session_id, archived_at FROM bot_session_links ORDER BY id').all();
  done(first);
  await until(() => plan.current_step === 1, 'the peer step');
  const peer = await f.chat('/executions/claim', null, 'POST', { operationId: randomUUID(), executorId: 'desktop-fixture' }, f.peerActor);
  await f.chat(`/conversations/${f.scope.id}/executions/${peer.execution.id}`, null, 'POST', {
    operationId: randomUUID(), executorId: 'desktop-fixture', action: 'complete', epoch: peer.execution.epoch,
  }, f.peerActor);
  assert.equal(plan.status, 'waiting');
  const rows = laneRows();
  const ctx = { db: f.database.drizzle, endpoint: f.chatEndpoint, selfId: f.human.id, current: () => true,
    get: route => f.chat(route, null, 'GET'), actorId: local => f.actors.find(actor => actor.externalId === local)?.id };
  const inspect = expected => inspectWaitingGroupSession(ctx, f.scope.id, plan.id, expected);
  assert.equal(await inspect(original), first.id);
  const originalRoom = { ...f.scope };
  for (const patch of [{ dissolved_at: new Date().toISOString(), archived: false }, { kind: 'direct' }]) {
    Object.assign(f.scope, patch);
    assert.equal(await inspect(original), null, JSON.stringify(patch));
    for (const key of Object.keys(patch)) delete f.scope[key];
    Object.assign(f.scope, originalRoom);
  }
  assert.equal(await inspect({ ...original, sessionId: randomUUID() }), null);
  assert.equal(await inspect({ ...original, deviceId: deskId }), null);
  assert.equal(await inspect({ ...original, access: { ...original.access, revision: original.access.revision + 1 } }), null);
  assert.deepEqual(laneRows(), rows);
  const at = f.requests.length;
  await f.restart();
  await f.advance(1000);
  const successor = await until(() => f.maker().listActiveSessions().find(routeActor), 'the successor after restart');
  assert.equal(successor.id, first.id);
  assert.equal(successor.sent.length, 1);
  done(successor);
  await until(() => plan.status === 'done', 'successor settlement');
  assert.equal(f.requests.slice(at).filter(req => req.body?.action === 'continue').length, 1);
  assert.equal(f.requests.slice(at).filter(req => req.body?.action === 'complete').length, 1);
  assert.deepEqual(laneRows(), rows);
});

test('keeps old Chat Server capabilities at G1 without idle probes', async t => {
  const f = await fixture(t, { legacy: true });
  const group = (await f.get()).blocks[0];
  assert.equal(group.primitive, BOT_GROUP_READ_ONLY_PRIMITIVE);
  assert.equal(group.data.supportsGroupExecution, false);
  const reads = f.requests.length;
  await f.advance(60_000);
  assert.equal(f.requests.length, reads);
  assert.equal(f.requests.filter(req => req.route.startsWith('/executions/')).length, 0);
});

test('refreshes local bot_profiles on companion materialization after actor.changed', async t => {
  const f = await fixture(t);
  const lateActorId = randomUUID();
  const lateBotId = 'late-cloud-buddy';
  const lateActor = { id: lateActorId, kind: 'bot', externalId: lateBotId, name: 'Late buddy', homeDeviceId: hostId };
  f.actors.push(lateActor);
  f.members.push({ ...lateActor, state: 'joined', role: 'member', ownerActorId: f.human.id, guestAccess: 'chat', accessRevision: 1 });
  f.push(f.sockets[0], null, [{ type: 'actor.changed', entityId: lateActorId }]);
  await f.advance(500);
  await assert.rejects(f.send('Too early by botId', [lateBotId]), /MENTION_UNAVAILABLE/);
  await f.send('Wait for materialize', [lateActorId]);
  await f.advance(500);
  const queued = [...f.executions.values()].find(row => row.bot_id === lateActorId);
  assert.equal(queued?.status, 'queued', 'unmaterialized companion must stay unclaimed');
  await f.database.drizzle.insert(botProfiles).values({ id: lateBotId, displayName: 'Late buddy', createdAt: t0, updatedAt: t0 }).run();
  await f.database.drizzle.insert(botProfileVersions).values({ id: randomUUID(), botId: lateBotId, version: 1, createdAt: t0 }).run();
  f.refreshExecution();
  await f.send('Mention by local botId', [lateBotId]);
  await f.advance(250);
  await f.advance(250);
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'late companion claims work after refreshExecution');
  done(session, 'Claimed after materialize');
  await until(() => queued.status === 'succeeded', 'queued execution settles after materialize');
  await f.advance(250);
  await f.advance(250);
  const second = await until(() => [...f.executions.values()].find(row => row.bot_id === lateActorId && row.id !== queued.id && row.status === 'running'), 'second execution claimed');
  done(session, 'Second reply after materialize');
  await until(() => second.status === 'succeeded', 'second execution completes');
  await f.advance(500);
  const reqsBefore = f.requests.length;
  f.refreshExecution();
  await f.advance(1_000);
  assert.equal(f.requests.length, reqsBefore, 'no-op refreshExecution must not re-fetch /actors or /availability');
});

test('discovers newly materialized local companion even before actor.changed arrives', async t => {
  const f = await fixture(t, { loopback: true });
  const earlyActorId = randomUUID();
  const earlyBotId = 'early-materialized-buddy';
  const earlyActor = { id: earlyActorId, kind: 'bot', externalId: earlyBotId, name: 'Early buddy', homeDeviceId: hostId };
  f.actors.push(earlyActor);
  f.members.push({ ...earlyActor, state: 'joined', role: 'member', ownerActorId: f.human.id, guestAccess: 'chat', accessRevision: 1 });
  await f.database.drizzle.insert(botProfiles).values({ id: earlyBotId, displayName: 'Early buddy', createdAt: t0, updatedAt: t0 }).run();
  await f.database.drizzle.insert(botProfileVersions).values({ id: randomUUID(), botId: earlyBotId, version: 1, createdAt: t0 }).run();
  f.refreshExecution();
  await f.advance(500);
  await until(() => f.requests.some(({ route, body }) =>
    route === '/executions/availability' && body.botIds.includes(earlyActorId)), 'early companion in the execution directory');
  await f.send('Reach early materialized buddy', [earlyBotId]);
  await f.advance(500);
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'early companion claims work');
  done(session, 'Done from reverse race');
  await until(() => [...f.executions.values()].some(row => row.bot_id === earlyActorId && row.status === 'succeeded'), 'early execution completes');
});

test('host agentTools prioritizes visible groups over personally hidden groups during name resolution', async t => {
  await fixture(t);
  const selfId = randomUUID();
  const visibleId = randomUUID();
  const hiddenSameNameId = randomUUID();
  const hiddenExactPrefixId = randomUUID();
  const baseRoom = (id, name) => ({
    id, kind: 'group', name, topic: '', avatar: null, state: 'joined', role: 'owner',
    archived: false, dissolved_at: null, latest_seq: '1', created_at: '2026-12-01T00:00:00.000Z',
  });
  const rooms = [
    baseRoom(visibleId, '产品讨论'),
    baseRoom(hiddenSameNameId, '产品讨论'),
    baseRoom(hiddenExactPrefixId, '产品'),
  ];
  const hiddenIds = new Set([hiddenSameNameId, hiddenExactPrefixId]);
  let listStateReads = 0;
  const clock = 1_000;
  const entry = createHostGroupEntry({
    translate: key => key,
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    now: () => clock,
    captureAccess: () => () => {},
    request: async route => {
      if (route === '/me') {
        return {
          actor: { id: selfId, kind: 'user', name: 'Owner' },
          capabilities: { conversationListStateVersion: 1, messageSearch: 1 },
        };
      }
      if (route === '/actors') return [{ id: selfId, kind: 'user', name: 'Owner' }];
      if (route.startsWith('/conversation-list-state')) {
        listStateReads += 1;
        return [...hiddenIds].map(conversationId => ({ conversationId, hidden: true, revision: 1 }));
      }
      if (route === '/conversations' || route.startsWith('/conversations?')) {
        const includeHidden = route.includes('includeHidden=true');
        return includeHidden ? rooms : rooms.filter(r => !hiddenIds.has(r.id));
      }
      const snap = route.match(/^\/conversations\/([^/]+)\/snapshot$/);
      if (snap) {
        const room = rooms.find(r => r.id === snap[1]);
        return { room, members: [{ id: selfId, kind: 'user', name: 'Owner', state: 'joined', role: 'owner' }], messages: [], cursor: '1' };
      }
      throw new Error(`Unexpected route: ${route}`);
    },
  });

  const sameName = await entry.agentTools.getGroup({ groupId: '产品讨论' });
  assert.equal(sameName.ok, true, JSON.stringify(sameName));
  assert.equal(sameName.group_id, visibleId);

  const partialMatch = await entry.agentTools.getGroup({ groupId: '产品' });
  assert.equal(partialMatch.ok, true, JSON.stringify(partialMatch));
  assert.equal(partialMatch.group_id, visibleId);

  assert.equal(listStateReads, 1);

  const active = await entry.agentTools.listGroups({});
  assert.equal(active.ok, true);
  assert.deepEqual(active.groups.map(g => g.group_id), [visibleId]);
  const all = await entry.agentTools.listGroups({ includeArchived: true });
  assert.equal(all.ok, true);
  assert.equal(all.groups.length, 3);
  entry.dispose();
});
async function nativeGroups(t) {
  let occupancy;
  t.after(() => occupancy?.release());
  const changes = [];
  const native = { changed: id => changes.push(id) };
  const f = await fixture(t, { loopback: true, native });
  occupancy = await acquireHostAdmission(path.dirname(f.sqlite.name), {
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  const lease = { profile: occupancy.admission.profile, assertDeliveryCurrent: occupancy.admission.assertCurrent,
    assertCurrent() { f.assertWritable(); occupancy.admission.assertCurrent(); } };
  const owner = getActiveDataOwnerPushStamp();
  const api = assembleNativeGroupRooms({
    current: () => ({ lease, physicalProfile: lease.profile, db: f.database, ownerId,
      ownerGeneration: owner.ownerGeneration, holdGeneration: f.profileHoldGeneration() }),
    assertWritable: f.assertWritable,
  }, () => native.detached ? null : f.groupEntry());
  const groupId = f.scope.id;
  const ctx = { caller: 'local', callerDocument: randomUUID(), owner, signal: new AbortController().signal,
    registerReplyCheck(check) { native.replyCheck = check; },
    assertCallerAuthorized() { if (native.navigated) throw Error('Document changed'); } };
  const request = () => ({
    principal: ownerId, requestId: randomUUID(), receiptLifetime: new AbortController().signal,
    assertReadable(room) { if (room !== undefined) assert.equal(room, groupId); },
    assertWritable() {
      if (native.revoked) throw Error('Room revoked');
      native.onCheck?.();
    },
  });
  const invoke = (name, input, auth = request()) => api['maker:' + name]([input], ctx, auth);
  const writes = () => f.requests.filter(r => r.route.startsWith('/conversations') && r.method !== 'GET');
  changes.length = 0;
  return { f, invoke, native, groupId, changes, writes, request, retire: occupancy.release };
}

test('native group dispatches all fourteen room, plan and thread actions with original receipts', async t => {
  const { f, invoke, native, groupId, writes, changes, request } = await nativeGroups(t);
  const root = f.say(f.human, 'Discuss');
  const run = async (key, input) => {
    const result = await invoke(key, input);
    assert.equal(result.ok, true, key + ' ' + JSON.stringify(result));
    return result;
  };
  const auth = request();
  const input = { name: 'Team', botIds: [f.actor.externalId] };
  const create = () => invoke('bot-group:create', input, auth);
  const [first, second] = await Promise.all([create(), create()]);
  assert.equal(first.ok, true);
  assert.deepEqual(first, second);
  assert.deepEqual(f.rooms.find(r => r.id === first.groupId).participants, [f.botActor]);
  assert.deepEqual(await create(), first);
  await assert.rejects(invoke('bot-group:create', { ...input, name: 'Changed' }, auth), /OPERATION_CONFLICT/);
  assert.equal(writes().length, 1);
  assert.deepEqual(changes, ['']);
  await run('bot-group:update', { groupId, name: 'New name', autoContinue: false });
  assert.equal(f.scope.name, 'New name');
  assert.equal(chatServerWorkspaces(f.chatEndpoint, f.human.id, () => true).readPrimary(groupId).autoContinue, false);
  await run('bot-group:continue', groupId);
  assert.ok(writes().some(r => r.route.endsWith('/' + root.id + '/continue')));
  const plan = { id: randomUUID(), creator_id: f.human.id, kind: 'work', source_message_id: root.id,
    revision: 1, current_step: 0, status: 'proposed', steps: [0, 1].map(position => ({ position, botId: f.peerActor, status: 'pending' })) };
  f.plans.push(plan);
  for (const name of ['start', 'continue', 'retry', 'edit', 'dismiss']) {
    await run('bot-group:plan-' + name, { groupId, planId: plan.id, ...(name === 'edit' ? { action: 'remove', position: 1 } : {}) });
  }
  plan.status = 'proposed';
  await run('bot-group:stop', groupId);
  assert.deepEqual(writes().filter(r => r.route.includes('/plans/')).map(r => r.body.action),
    ['start', 'continue', 'retry', 'remove', 'dismiss', 'stop']);
  await run('chat-server:followThread', { groupId, rootId: root.id, following: true });
  assert.deepEqual([native.cursor.threadRootId, native.cursor.readSeq, native.cursor.following], [root.id, '0', true]);
  await run('chat-server:reply', { groupId, rootId: root.id, text: 'Reply', clientId: randomUUID(), mentions: { all: false, botIds: [] } });
  const reply = f.messages.find(m => m.threadRootId === root.id);
  assert.equal(reply.content[0].text, 'Reply');
  const botRoot = f.say(f.actor, 'Bot topic');
  await run('chat-server:reply', { groupId, rootId: botRoot.id, text: 'Plain reply', clientId: randomUUID(), mentions: { all: false, botIds: [] } });
  assert.deepEqual(writes().at(-1).body.mentions, [f.botActor]);
  await run('chat-server:reply', { groupId, rootId: botRoot.id, text: 'Rich reply', clientId: randomUUID(), mentions: { all: false, botIds: [] }, skipRootAuthorInference: true });
  assert.deepEqual(writes().at(-1).body.mentions, []);
  const quoted = await run('chat-server:reply', { groupId, rootId: root.id, text: 'Quoted', clientId: randomUUID(),
    quote: { messageId: reply.id }, mentions: { all: false, botIds: [] } });
  assert.equal(f.messages.find(m => m.id === quoted.messageId).content[0].type, 'card');
  const shared = await run('chat-server:shareToMain', { groupId, messageId: reply.id });
  assert.equal(f.messages.find(m => m.id === shared.messageId).threadRootId, null);
  await run('bot-group:set-members', { groupId, botIds: [f.actor.externalId] });
  assert.equal(f.members.find(m => m.id === f.peerActor).state, 'removed');
  await run('bot-group:delete', groupId);
  assert.equal(f.scope.archived, true);
});

test('native group fences HTTP sends, room changes and cursor writes after loss of authority', async t => {
  const { f, invoke, native, groupId, changes, writes, retire } = await nativeGroups(t);
  const rootId = f.say(f.human, 'Topic').id;
  const planId = randomUUID();
  f.plans.push({ id: planId, revision: 1, status: 'proposed', creator_id: f.human.id, steps: [] });
  const check = async (key, input, target, revoke) => {
    let reached = false;
    native.beforeNetwork = (route, method) => {
      if (method !== 'GET' && route.endsWith(target)) {
        reached = true;
        revoke();
      }
    };
    await assert.rejects(invoke(key, input));
    assert.equal(reached, true, key);
    assert.deepEqual(writes(), []);
    assert.deepEqual(changes, []);
  };
  await check('bot-group:update', { groupId, name: 'Blocked' }, groupId, () => { native.revoked = true; });
  native.revoked = false;
  await check('bot-group:plan-start', { groupId, planId }, planId, () => { native.navigated = true; });
  native.navigated = false;
  await check('bot-group:set-members', { groupId, botIds: [f.actor.externalId] }, '/members', () => { native.detached = true; });
  native.detached = false;
  await check('chat-server:followThread', { groupId, rootId, following: true }, '/read', retire);
  assert.equal(native.cursor, undefined);
});

for (const attempt of [1, 2]) {
  test('native group lease retired before 401 on attempt ' + attempt + ' forbids account changes', async t => {
    const { invoke, native, groupId, writes, changes, retire } = await nativeGroups(t);
    let refresh = 0, invalidate = 0;
    native.expired = true;
    native.refresh = () => { refresh++; native.expired = true; return true; };
    native.invalidate = () => { invalidate++; };
    native.unauthorized = () => { if (writes().length === attempt) retire(); };
    await assert.rejects(invoke('bot-group:update', { groupId, name: 'Rejected' }));
    assert.equal(writes().length, attempt);
    assert.equal(refresh, attempt - 1);
    assert.equal(invalidate, 0);
    assert.deepEqual(changes, []);
  });
}

test('native group returns the committed group id across hold and replay without notifying', async t => {
  const { invoke, native, f, request, changes, writes } = await nativeGroups(t);
  const auth = request();
  const create = () => invoke('bot-group:create', { name: 'Confirmed', botIds: [f.actor.externalId] }, auth);
  native.afterCreate = () => { f.hold(true); };
  const created = await create();
  assert.deepEqual(created, { ok: true, groupId: f.rooms.at(-1).id });
  assert.equal(native.replyCheck(), true);
  f.hold(true);
  assert.deepEqual(await create(), created);
  f.hold(false);
  assert.equal(writes().length, 1);
  assert.deepEqual(changes, []);
  native.navigated = true;
  assert.equal(native.replyCheck(), false);
  await assert.rejects(create(), /Document changed/);
});

test('native group preserves an unknown receipt across hold and replay without repeating the post', async t => {
  const { invoke, f, request, groupId, changes, writes } = await nativeGroups(t);
  const auth = request();
  const rootId = f.say(f.human, 'Root').id;
  const reply = () => invoke('chat-server:reply', { groupId, rootId, text: 'Once', clientId: auth.requestId,
    mentions: { all: false, botIds: [] } }, auth);
  f.dropMessageReceipt(() => { f.hold(true); f.hold(false); });
  await assert.rejects(reply(), /RESULT_UNKNOWN/);
  await assert.rejects(reply(), /RESULT_UNKNOWN/);
  assert.equal(f.messages.filter(m => m.threadRootId === rootId).length, 1);
  assert.equal(writes().length, 1);
  assert.deepEqual(changes, []);
});

test('native group discards a pre-dispatch hold refusal before the next authorized attempt', async t => {
  const { invoke, f, request, changes, writes } = await nativeGroups(t);
  const auth = request();
  const create = () => invoke('bot-group:create', { name: 'Retry', botIds: [f.actor.externalId] }, auth);
  const pending = create();
  f.hold(true);
  await assert.rejects(pending, /PRECONDITION_FAILED/);
  assert.equal(writes().length, 0);
  assert.deepEqual(changes, []);
  f.hold(false);
  f.refreshExecution();
  await until(f.executionReady, 'resumed execution');
  assert.deepEqual(changes, [''], 'executor restart publishes once');
  changes.length = 0;
  const result = await create();
  assert.equal(result.ok, true);
  assert.deepEqual(await create(), result);
  assert.equal(writes().length, 1);
  assert.deepEqual(changes, ['']);
});

test('native group rechecks a room after a 401 at the actual retry dispatch', async t => {
  const { invoke, native, groupId, changes, writes, f } = await nativeGroups(t);
  const rename = () => invoke('bot-group:update', { groupId, name: 'Renamed' });
  let refreshed = 0;
  native.refresh = () => { refreshed++; return true; };
  native.expired = true;
  assert.equal((await rename()).ok, true);
  assert.equal(refreshed, 1);
  assert.equal(writes().length, 2);
  assert.equal(writes()[0].body.operationId, writes()[1].body.operationId);
  native.expired = true;
  native.beforeNetwork = (_, method) => {
    if (method === 'PATCH' && refreshed === 2) native.revoked = true;
  };
  await assert.rejects(invoke('bot-group:update', { groupId, name: 'Forbidden' }));
  assert.equal(native.revoked, true);
  assert.equal(writes().length, 3);
  assert.equal(f.scope.name, 'Renamed');
  assert.deepEqual(changes, [groupId]);
});

test('native group suppresses notification if the document retires after the create receipt', async t => {
  const { invoke, native, f, changes, writes } = await nativeGroups(t);
  native.onCheck = () => {
    if (writes().length) queueMicrotask(() => { native.navigated = true; });
  };
  await assert.rejects(invoke('bot-group:create', { name: 'Team', botIds: [f.actor.externalId] }));
  assert.equal(writes().length, 1);
  assert.equal(native.navigated, true);
  assert.deepEqual(changes, []);
});

test('native group skips the local settings write after an authorized PATCH loses its lease', async t => {
  const { invoke, native, f, groupId, changes, writes, retire } = await nativeGroups(t);
  const store = chatServerWorkspaces(f.chatEndpoint, f.human.id, () => true);
  assert.equal(store.readPrimary(groupId), null);
  native.onCheck = () => {
    if (writes().some(r => r.method === 'PATCH')) queueMicrotask(retire);
  };
  await assert.rejects(invoke('bot-group:update', { groupId, name: 'Accepted', autoContinue: true }));
  assert.equal(f.scope.name, 'Accepted');
  assert.equal(store.readPrimary(groupId), null);
  assert.deepEqual(changes, []);
});

test('native group never repeats a committed thread post with a lost response', async t => {
  const { invoke, f, request, groupId, changes, writes } = await nativeGroups(t);
  const auth = request();
  const rootId = f.say(f.human, 'Root').id;
  const reply = () => invoke('chat-server:reply', { groupId, rootId, text: 'Once', clientId: auth.requestId,
    mentions: { all: false, botIds: [] } }, auth);
  f.dropMessageReceipt();
  await assert.rejects(reply(), /RESULT_UNKNOWN/);
  await assert.rejects(reply(), /RESULT_UNKNOWN/);
  assert.equal(f.messages.filter(m => m.threadRootId === rootId).length, 1);
  assert.equal(writes().length, 1);
  assert.deepEqual(changes, []);
});

for (const reason of ['hold', 'account']) {
  test('native group blocks a reply across a change of ' + reason, async t => {
    const { invoke, f, groupId, changes, writes } = await nativeGroups(t);
    const rootId = f.say(f.human, 'Root').id;
    let reached = false;
    f.beforeMessageDispatch(() => {
      reached = true;
      if (reason === 'account') f.switchOwner();
      else { f.hold(true); f.hold(false); }
    });
    await assert.rejects(invoke('chat-server:reply', { groupId, rootId, text: 'Late', clientId: randomUUID(),
      mentions: { all: false, botIds: [] } }));
    assert.equal(reached, true);
    assert.deepEqual(writes(), []);
    assert.deepEqual(changes, []);
  });
}

test('native group stop losing its lease during validation preserves an edit rerun', async t => {
  const room = randomUUID(), message = randomUUID(), self = randomUUID();
  let stopping = false, live = true;
  const patch = Promise.withResolvers(), started = Promise.withResolvers();
  const edits = createChatMessageEdits({
    current: () => true, self: () => self, resolveRoomId: id => id,
    async validateRoom() { if (stopping) queueMicrotask(() => { live = false; }); },
    async api(route, method) {
      if (route.endsWith('/executions')) return [{ source_message_id: message, status: 'running' }];
      if (method === 'PATCH') { started.resolve(); return patch.promise; }
      if (method === 'POST') return {};
      return { id: message, authorId: self, origin: 'chat', revision: 1, seq: '1', content: [{ type: 'text', text: 'old' }] };
    },
    hasSourcePlanning: () => false, retirePlanning() {}, checkRoomLeases() {}, changed() {},
  });
  t.after(() => edits.dispose());
  const editing = edits.editMessage({ groupId: room, messageId: message, text: 'new', expectedRevision: 1, clientId: randomUUID() });
  await started.promise;
  stopping = true;
  await edits.beforeStop(room, undefined, () => { if (!live) throw Error('Retired'); });
  patch.resolve({ id: message, revision: 2 });
  assert.equal(live, false);
  assert.equal((await editing).rerun, 'restarted');
});

const archivedNotices = f => f.emitted.filter(event => event.type === 'session_changed' && event.patch?.status === 'archived');
const taskStatus = (f, id) => f.sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(id).status;

async function finishedCompanionLane(f) {
  await f.send('Please draft this', [f.botActor]);
  await f.advance();
  const session = await until(() => f.maker().listActiveSessions().find(routeActor), 'the companion lane');
  done(session);
  await until(() => [...f.executions.values()][0].status === 'succeeded', 'the execution receipt');
  assert.equal(await dbLaneCount(session.id), 1);
  return session.id;
}

function cloneLane(f, sourceId, routeKey) {
  const id = randomUUID();
  f.sqlite.prepare('CREATE TEMP TABLE task_clone AS SELECT * FROM sessions WHERE id = ?').run(sourceId);
  f.sqlite.prepare('UPDATE task_clone SET id = ?').run(id);
  f.sqlite.prepare('CREATE TEMP TABLE link_clone AS SELECT * FROM bot_session_links WHERE session_id = ?').run(sourceId);
  f.sqlite.prepare('UPDATE link_clone SET id = ?, session_id = ?, route_key = ?').run(randomUUID(), id, routeKey);
  f.sqlite.exec(`INSERT INTO sessions SELECT * FROM task_clone; INSERT INTO bot_session_links SELECT * FROM link_clone;
    DROP TABLE task_clone; DROP TABLE link_clone`);
  return id;
}

test('tells task lists when a removed owner’s finished companion lane is archived', async t => {
  const f = await fixture(t, { extraRooms: 1 });
  const lane = await finishedCompanionLane(f);
  await f.send('@Cindy Check the proposal', [f.assistantId]);
  await f.advance();
  const cindy = await until(() => f.maker().listActiveSessions().find(session => session.id !== lane && routeActor(session)), 'the group Cindy task');
  done(cindy);
  await until(() => [...f.executions.values()].every(row => row.status === 'succeeded'), 'the group Cindy receipt');
  const otherRoomLane = cloneLane(f, lane, `group:${f.rooms[1].id}:access:owner:1`);
  await f.restart();
  assert.equal(f.maker().listActiveSessions().some(session => session.id === lane), false);
  f.scope.state = 'left';
  assert.equal((await f.groupEntry().listDesktopGroups()).ok, true);
  await until(() => taskStatus(f, lane) === 'archived', 'the archived lane row');
  await until(() => archivedNotices(f).length, 'the archived task notice');
  assert.deepEqual(archivedNotices(f).map(({ sessionId, patch, ownerStamp }) => ({ sessionId, patch, ownerStamp })),
    [{ sessionId: lane, patch: { status: 'archived' }, ownerStamp: getActiveDataOwnerPushStamp() }]);
  assert.equal(taskStatus(f, otherRoomLane), 'active');
  assert.equal(taskStatus(f, cindy.id), 'active');
  await f.groupEntry().cleanupDetachedRoom(f.scope.id);
  assert.equal(archivedNotices(f).length, 1);
});

for (const [change, mutate] of [
  ['was restored', (f, id) => { f.sqlite.prepare("UPDATE sessions SET status = 'active' WHERE id = ?").run(id); }],
  ['was deleted', (f, id) => { f.sqlite.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run(id); }],
  ['belongs to a retiring account', () => beginAppSessionBoundary()],
]) test(`does not announce an archived lane that ${change} before the notice`, async t => {
  const f = await fixture(t);
  const lane = await finishedCompanionLane(f);
  const { client } = getCurrentDbClientSnapshot();
  const transact = client.tx;
  let archived = false, release;
  t.mock.method(client, 'tx', async (name, args) => {
    const result = await transact.call(client, name, args);
    if (name === 'botGroups.archiveLanes' && result.archivedSessionIds.includes(lane)) {
      archived = true;
      release = mutate(f, lane);
    }
    return result;
  });
  try { await f.groupEntry().cleanupDetachedRoom(f.scope.id); }
  finally { release?.(); }
  assert.equal(archived, true);
  assert.deepEqual(archivedNotices(f), []);
});

test('stops announcing lanes once the account starts switching', async t => {
  const f = await fixture(t);
  const lane = await finishedCompanionLane(f);
  cloneLane(f, lane, `group:${f.scope.id}:access:chat:1`);
  let release;
  f.hooks.onSessionPatched = () => { release ??= beginAppSessionBoundary(); };
  try { await f.groupEntry().cleanupDetachedRoom(f.scope.id); }
  finally { release?.(); }
  assert.equal(archivedNotices(f).length, 1);
});

test('keeps closing lanes and refreshing the group when an archive notice fails', async t => {
  const refreshed = [];
  const f = await fixture(t, { native: { changed: id => refreshed.push(id) } });
  const lane = await finishedCompanionLane(f);
  const second = cloneLane(f, lane, `group:${f.scope.id}:access:chat:1`);
  let failed = false;
  f.hooks.onSessionPatched = () => {
    if (failed) return;
    failed = true;
    throw new Error('LISTENER_FAILED');
  };
  const before = refreshed.length;
  await f.groupEntry().cleanupDetachedRoom(f.scope.id);
  assert.deepEqual(archivedNotices(f).map(event => event.sessionId).sort(), [lane, second].sort());
  await until(() => !f.maker().listActiveSessions().some(session => session.id === lane), 'the lane runtime close');
  assert.ok(refreshed.slice(before).includes(f.scope.id));
});
