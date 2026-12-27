import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { createChatExecutionCore, type ChatExecutionCorePorts } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import type { ChatLiveTaskCardRecord, ChatPendingTaskCardRecord } from '../../../desktop/src/main/maker-ipc/chatServerWorkspaces.js';
import { createServerApiClient } from '../../../desktop/src/main/serverApiClient.js';
import { buildBotGroupLiveTaskCard } from '../../../desktop/src/shared/botGroupChat.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostGroupChatRequest } from './group-chat-request.js';

const roomId = '10000000-0000-4000-8000-000000000001';
const botId = '20000000-0000-4000-8000-000000000001';
const lunaId = '20000000-0000-4000-8000-000000000002';
const selfId = '30000000-0000-4000-8000-000000000001';
const cardMessageId = '70000000-0000-4000-8000-000000000001';
const topicId = '70000000-0000-4000-8000-000000000009';

for (const refusalCase of [
  { status: 400, code: 'MENTION_NOT_MEMBER' },
  { status: 409, code: 'MENTION_NOT_MEMBER' },
  { status: 400, code: 'MENTION_UNAVAILABLE' },
  { status: 400, code: 'INVALID_INPUT' },
] as const) {
  test(`preserves ${refusalCase.status} ${refusalCase.code} through Host group chat request so task card delivery drops teammate mentions and retries`, async context => {
    const t = lifoCleanup(context);
    const db = {} as DbClient;
    setCurrentDbClient(db, 'fixture-owner');
    t.after(() => clearCurrentDbClient(db));

    const members = [
      { id: botId, kind: 'bot' as const, name: 'Bot', displayName: 'Bot', nickname: null, state: 'joined' as const, ownerActorId: selfId, ownerName: 'Owner', role: 'member' as const, guestAccess: 'chat' as const, accessRevision: 1, avatar: null },
      { id: lunaId, kind: 'bot' as const, name: 'Luna', displayName: 'Luna', nickname: null, state: 'joined' as const, ownerActorId: selfId, ownerName: 'Owner', role: 'member' as const, guestAccess: 'chat' as const, accessRevision: 1, avatar: null },
      { id: selfId, kind: 'human' as const, name: 'Owner', displayName: 'Owner', nickname: null, state: 'joined' as const, ownerActorId: selfId, ownerName: 'Owner', role: 'owner' as const, guestAccess: 'none' as const, accessRevision: 1, avatar: null },
    ];
    const cardView = { taskId: 'task-1', deviceId: 'host-dev', title: 'Fix login', state: 'idle' as const, requesterName: 'Owner', botName: 'Bot' };
    const cardBlock = buildBotGroupLiveTaskCard(cardView, {
      task: 'Task', untitled: 'Untitled', states: { running: 'Running', waiting: 'Waiting', idle: 'Idle', failed: 'Failed' },
    });
    const posts: Array<{ operationId: string; mentions: string[]; threadRootId?: string; content: unknown[] }> = [];

    const server = createServer(async (req, res) => {
      const send = (value: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      const url = new URL(req.url!, 'http://localhost');
      if (url.pathname === `/v1/conversations/${roomId}/snapshot` && req.method === 'GET') {
        return send({
          room: { id: roomId, name: 'Room', kind: 'group', state: 'joined', archived: false, assistant: true },
          members,
          messages: [],
          cursor: '1',
        });
      }
      if (url.pathname === `/v1/conversations/${roomId}/messages/${cardMessageId}` && req.method === 'GET') {
        return send({
          id: cardMessageId,
          authorId: botId,
          deleted: false,
          threadRootId: topicId,
          revision: 1,
          content: [cardBlock],
        });
      }
      if (url.pathname === `/v1/conversations/${roomId}/messages/${cardMessageId}` && req.method === 'PATCH') {
        return send({ revision: 2 });
      }
      if (url.pathname === `/v1/conversations/${roomId}/messages` && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { operationId: string; mentions: string[]; threadRootId?: string; content: unknown[] };
        posts.push(body);
        if (body.mentions.includes(lunaId)) {
          return send({ error: { code: refusalCase.code, message: 'sensitive server message' } }, refusalCase.status);
        }
        return send({ id: `70000000-0000-4000-8000-00000000002${posts.length}`, revision: 1 });
      }
      return send({ error: { code: 'NOT_FOUND' } }, 404);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    const upstream = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const chatRequest = createHostGroupChatRequest({
      endpoint: () => upstream,
      serverApi: createServerApiClient({
        fetch: (url, init) => fetch(url, init),
        auth: { getAccessToken: () => 'fixture', refresh: async () => false, invalidateSession: async () => {} },
        locale: () => 'en',
        log: { debug() {}, warn() {}, error() {} },
      }),
    });
    const api: ChatExecutionCorePorts['request'] = (route, method, body, actorId) =>
      chatRequest(upstream, route, new AbortController().signal, method, body, actorId);

    let stored: Record<string, ChatLiveTaskCardRecord> = {
      [`${cardMessageId}:task-1`]: {
        ...cardView,
        messageId: cardMessageId,
        embedded: true,
        allowsTaskReturn: true,
        roomId,
        botId,
        openerTaskId: 'opener-1',
        threadRootId: topicId,
        requesterId: selfId,
        revision: 1,
        createdAt: Date.now(),
      },
    };
    let pending: Record<string, ChatPendingTaskCardRecord> = {};
    const warns: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    let drainedWaiter: { minPosts: number; resolve: () => void } | null = null;
    const notifyDrained = () => {
      if (drainedWaiter && posts.length >= drainedWaiter.minPosts && (stored[`${cardMessageId}:task-1`]?.outbox ?? []).length === 0) {
        const { resolve } = drainedWaiter;
        drainedWaiter = null;
        resolve();
      }
    };
    const core = createChatExecutionCore({
      current: () => true,
      request: api,
      workRequest: api,
      runtime: {
        readGroupTaskStatus: async () => ({ title: 'Fix login', state: 'idle' }),
        log: { warn: (message: string, meta?: Record<string, unknown>) => { warns.push({ message, meta }); } },
      } as unknown as ChatExecutionCorePorts['runtime'],
      selfId,
      selfDeviceId: 'host-dev',
      actors: [],
      executorId: 'host-group:test',
      assistantActorId: null,
      boundAssistantDevice: false,
      supportsExecutor: true,
      supportsTeammateMentions: true,
      singleSpeaker: false,
      companionHome: true,
      directRoomClaims: false,
      personalMask: false,
      personalMaskTools: false,
      localBot: () => undefined,
      disableTeammateMentions() {},
      deviceName: () => 'Host',
      readSnapshot: targetRoomId => api(`/conversations/${targetRoomId}/snapshot`),
      snapshot: targetRoomId => api(`/conversations/${targetRoomId}/snapshot`),
      recentSnapshot: targetRoomId => api(`/conversations/${targetRoomId}/snapshot`),
      groupRoom: async targetRoomId => targetRoomId,
      subscribe() {},
      changed() { notifyDrained(); },
      wakeWork() {},
      hasPlanning: () => false,
      replacePlanIntent: async () => undefined,
      quoteSnapshot: async () => { throw new Error('unused'); },
      projection: {
        memberName: member => member.name,
        publicMemberName: member => member.name,
        agentMemberName: member => member.name,
        messageView: () => { throw new Error('unused'); },
        isAssistant: member => member.assistant === true,
      },
      workspaces: () => ({ read: () => null, save() {} }) as unknown as ReturnType<ChatExecutionCorePorts['workspaces']>,
      projectFolders: { forWork: async () => ({ dir: null, continueConversation: false }), registered: () => [] } as unknown as ChatExecutionCorePorts['projectFolders'],
      ensureLaneRoom: async () => {},
      joinLaneRoom: async () => {},
      media: { download: async () => { throw new Error('unused'); }, upload: async () => [] },
      prepareReplyFiles: async () => { throw new Error('unused'); },
      prepareReplyImages: async () => { throw new Error('unused'); },
      statFile: async () => { throw new Error('unused'); },
      translate: key => key,
      taskCardStore: () => ({
        read: () => ({ ...stored }),
        save: value => { stored = value; notifyDrained(); },
        readPrivateOpeners: () => ({}),
        savePrivateOpeners() {},
        readPendingCards: () => structuredClone(pending),
        savePendingCards: value => { pending = structuredClone(value); },
      }),
      assistantSessionStore: () => ({ read: () => ({}), save() {} }),
      storedReply: async () => null,
      inputSender: async () => 'opener-1',
      registerToolAuthority: () => () => {},
      denyTool: () => { throw new Error('denied'); },
    });
    t.after(() => core.dispose());

    const waitForOutboxDrained = async (minPosts: number) => {
      if (posts.length >= minPosts && (stored[`${cardMessageId}:task-1`]?.outbox ?? []).length === 0) return;
      const deferred = Promise.withResolvers<void>();
      drainedWaiter = { minPosts, resolve: deferred.resolve };
      await core.syncTaskCards();
      notifyDrained();
      await deferred.promise;
    };

    await core.settleLaneTurn({
      sessionId: 'task-1',
      activeInputClientId: 'delegated-1',
      resultMessageClientId: 'reply-1',
      outcome: 'done',
      resultText: '@Luna Round 1 done',
    });
    await waitForOutboxDrained(2);

    await core.settleLaneTurn({
      sessionId: 'task-1',
      activeInputClientId: 'delegated-2',
      resultMessageClientId: 'reply-2',
      outcome: 'done',
      resultText: '@Luna Round 2 done',
    });
    await waitForOutboxDrained(4);

    assert.equal(posts.length, 4);
    assert.deepEqual(posts[0]?.mentions, [selfId, lunaId]);
    assert.equal(posts[1]?.operationId, posts[0]?.operationId);
    assert.deepEqual(posts[1]?.mentions, [selfId]);
    assert.equal(posts[1]?.threadRootId, topicId);
    assert.deepEqual(posts[2]?.mentions, [lunaId]);
    assert.equal(posts[3]?.operationId, posts[2]?.operationId);
    assert.deepEqual(posts[3]?.mentions, []);
    assert.deepEqual(stored[`${cardMessageId}:task-1`]?.outbox, []);
    assert.deepEqual(warns, [
      { message: 'Group task message mentions refused', meta: { phase: 'task mentions', code: refusalCase.code, status: refusalCase.status } },
      { message: 'Group task message mentions refused', meta: { phase: 'task mentions', code: refusalCase.code, status: refusalCase.status } },
    ]);
    assert.equal(JSON.stringify(warns).includes('sensitive server message'), false);
  });
}
