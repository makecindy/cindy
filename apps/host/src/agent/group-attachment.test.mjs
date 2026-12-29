import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { createGroupChatToolCallbacks } from '../../../desktop/src/main/mcp-integrations/groupChatToolCallbacks.ts';
import { resolveHelperSurface } from '../../../desktop/src/main/mcp-integrations/helperSurface.ts';
import { createDesktopTaskActionAuthorizer } from '../../../desktop/src/main/maker-ipc/taskActionHost.ts';
import { getConfirmationAttachments } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostGroupEntry } from './group-entry.ts';

function parsePayload(result) {
  const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '{}';
  return JSON.parse(text);
}

test('apps/host group attachment tools share signing, forced confirmation, upload reuse, and identical receipts', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-group-pdf-')));
  const workingDir = path.join(root, 'workspace');
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(workingDir, { recursive: true });
  await fs.mkdir(profileDir, { recursive: true });
  const pdf1 = Buffer.from('%PDF-1.4\nhost-report-1\n');
  const pdf2 = Buffer.from('%PDF-1.4\nhost-report-2\n');
  await fs.writeFile(path.join(workingDir, 'q4-summary.pdf'), pdf1);
  await fs.writeFile(path.join(workingDir, 'q4-appendix.pdf'), pdf2);

  const ownerId = 'owner-host-pdf';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  configureAppDataDir(path.join(profileDir, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  const sessionId = 'host-bot-private';
  const botId = 'bot-nova-host';
  const deviceId = 'device-host-1';
  const selfId = randomUUID();
  const botActorId = randomUUID();
  const internalGroupId = randomUUID();
  const externalGroupId = randomUUID();
  const threadRootId = randomUUID();
  const now = Date.now();

  setCurrentDbClient(db, ownerId);
  await db.drizzle.insert(sessions).values({
    id: sessionId,
    title: 'Nova Private',
    workingDir,
    source: 'bot',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  await db.drizzle.insert(botProfiles).values({
    id: botId,
    displayName: 'Nova',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  await db.drizzle.insert(botSessionLinks).values({
    id: 'link-host-nova',
    botId,
    sessionId,
    role: 'canonical',
    createdAt: now,
  });

  const internalRoom = {
    id: internalGroupId,
    kind: 'group',
    state: 'joined',
    role: 'owner',
    name: '财务内部群',
    topic: '',
    description: '',
    external: false,
    response_mode: 'all',
    speaking_mode: 'auto',
    allow_member_mention_all: false,
    allow_mention_all_bots: true,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
    revision: 1,
    archived: false,
    dissolved_at: null,
  };
  const externalRoom = {
    ...internalRoom,
    id: externalGroupId,
    name: '外部合作群',
    external: true,
  };
  const members = [
    {
      id: selfId,
      kind: 'human',
      name: 'Owner',
      displayName: 'Owner',
      state: 'joined',
      role: 'owner',
      avatar: null,
      nickname: null,
      ownerActorId: selfId,
      ownerName: 'Owner',
      guestAccess: 'none',
      accessRevision: 1,
    },
    {
      id: botActorId,
      kind: 'bot',
      name: 'Nova',
      displayName: 'Nova',
      state: 'joined',
      role: 'member',
      avatar: null,
      nickname: null,
      ownerActorId: selfId,
      ownerName: 'Owner',
      guestAccess: 'tools',
      accessRevision: 1,
    },
  ];
  const rootMessage = {
    id: threadRootId,
    seq: '10',
    authorId: selfId,
    author: { kind: 'human', name: 'Owner' },
    title: 'Q4 财报复核',
    content: [{ type: 'text', text: '请把整理好的 PDF 发到这个话题里。' }],
    origin: 'user',
    createdAt: '2026-12-01T10:01:00.000Z',
    deleted: false,
    threadRootId: null,
    replyCount: 0,
  };

  let mediaSeq = 0;
  let messageSeq = 100;
  const mediaPrepares = [];
  const mediaCompleted = [];
  const putUploads = [];
  const postedMessages = [];
  let failSecondPutOnce = true;

  const entry = createHostGroupEntry({
    endpoint: () => 'https://chat.host.test',
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    captureAccess: () => () => {},
    execution: {
      deviceId: () => deviceId,
      companionCanClaim: id => id === botId,
      bind: () => { throw new Error('unused'); },
      log: () => {},
    },
    mediaFetch: async (input, init) => {
      const url = String(input);
      const id = url.split('/').at(-1);
      putUploads.push({ url, id, method: init?.method, contentType: init?.headers?.['Content-Type'] });
      if (failSecondPutOnce && mediaPrepares.find(p => p.id === id)?.name === 'q4-appendix.pdf') {
        failSecondPutOnce = false;
        return new Response(null, { status: 503 });
      }
      return new Response('', { status: 200 });
    },
    request: async (route, _signal, method = 'GET', body, actorId) => {
      const { pathname } = new URL(route, 'https://chat.host.test');
      if (pathname === '/me') {
        return {
          actor: { id: selfId, kind: 'human', name: 'Owner' },
          capabilities: { conversationListStateVersion: 1, messageSearch: 1, independentReplies: 1 },
        };
      }
      if (pathname === '/actors') {
        return [
          { id: selfId, kind: 'human', externalId: 'self', name: 'Owner' },
          { id: botActorId, kind: 'bot', externalId: botId, name: 'Nova', homeDeviceId: deviceId, disabled: false },
        ];
      }
      if (pathname === '/conversation-list-state') return [];
      if (pathname === '/conversations') return [internalRoom, externalRoom];
      const snapMatch = /^\/conversations\/([^/]+)\/snapshot$/.exec(pathname);
      if (snapMatch) {
        const room = snapMatch[1] === internalGroupId ? internalRoom : externalRoom;
        return { room, members, messages: snapMatch[1] === internalGroupId ? [rootMessage] : [], cursor: '10' };
      }
      const msgMatch = /^\/conversations\/([^/]+)\/messages\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && msgMatch) {
        if (msgMatch[1] === internalGroupId && msgMatch[2] === threadRootId) return rootMessage;
        throw new Error('NOT_FOUND');
      }
      const mediaMatch = /^\/conversations\/([^/]+)\/media$/.exec(pathname);
      if (method === 'POST' && mediaMatch) {
        const id = `host-media-${++mediaSeq}`;
        mediaPrepares.push({ roomId: mediaMatch[1], actorId, id, ...body });
        return { id, uploadUrl: `https://upload.host.test/${id}` };
      }
      const completeMatch = /^\/conversations\/([^/]+)\/media\/([^/]+)\/complete$/.exec(pathname);
      if (method === 'POST' && completeMatch) {
        mediaCompleted.push({ roomId: completeMatch[1], mediaId: completeMatch[2], actorId });
        return {};
      }
      const postMatch = /^\/conversations\/([^/]+)\/messages$/.exec(pathname);
      if (method === 'POST' && postMatch) {
        const id = randomUUID();
        const seq = String(++messageSeq);
        postedMessages.push({ roomId: postMatch[1], actorId, body, id, seq });
        return { id, seq };
      }
      throw new Error(`Unhandled route: ${method} ${route}`);
    },
  });

  const confirmCalls = [];
  const authorizeCall = createDesktopTaskActionAuthorizer({
    getSession: id => (id === sessionId ? { id, isTurnRunning: () => true, getTurnGeneration: () => 1 } : undefined),
    input: () => ({
      key: 'host-pdf-turn',
      boundary: 'active-turn',
      ownerInput: true,
      receiptRoute: true,
      permission: { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true },
    }),
    confirm: async (sid, tool, args) => {
      confirmCalls.push({ sid, tool, summary: getConfirmationAttachments(args) });
      return true;
    },
  });

  const groupChat = createGroupChatToolCallbacks({
    getService: () => entry.agentTools,
    withAccountDataAccess: async (_sid, op) => op(async () => undefined),
  });
  const server = createXdtHelperMcpServer(
    {
      authorizeCall,
      groupChat,
      resolveSurface: async ({ sessionId: sid }) => resolveHelperSurface(db, sid),
    },
    { agentKind: 'pi', workingDir, getSessionContext: () => ({ agentKind: 'pi', workingDir, sessionId }) },
  );
  const client = new Client({ name: 'host-group-attachment-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  t.after(async () => {
    await client.close();
    await server.close();
    entry.dispose();
    clearCurrentDbClient(db);
    await db.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  const call = async (name, args) =>
    parsePayload(await client.callTool({ name: 'call_tool', arguments: { name, args } }));

  const externalDenied = await call('prepare_group_attachment', {
    group_id: externalGroupId,
    source: { kind: 'workspace', path: 'q4-summary.pdf' },
  });
  assert.equal(externalDenied.ok, false, JSON.stringify(externalDenied));
  assert.equal(externalDenied.errorCode, 'EXTERNAL_GROUP', JSON.stringify(externalDenied));
  assert.equal(confirmCalls.length, 0);

  const mainRef1 = await call('prepare_group_attachment', {
    group_id: internalGroupId,
    source: { kind: 'workspace', path: 'q4-summary.pdf' },
  });
  const mainRef2 = await call('prepare_group_attachment', {
    group_id: internalGroupId,
    source: { kind: 'workspace', path: 'q4-appendix.pdf' },
  });
  assert.equal(mainRef1.ok, true, JSON.stringify(mainRef1));
  assert.equal(mainRef2.ok, true, JSON.stringify(mainRef2));
  assert.equal(mainRef1.name, 'q4-summary.pdf');
  assert.equal(mainRef1.size, pdf1.length);

  const mainFail = await call('send_group_message', {
    group_id: internalGroupId,
    attachment_refs: [mainRef1.attachment_ref, mainRef2.attachment_ref],
    as_teammate: true,
    idempotency_key: 'host-main-pdf-retry-1',
  });
  assert.equal(mainFail.ok, false);
  assert.equal(postedMessages.length, 0);
  assert.equal(confirmCalls.length, 1);
  assert.deepEqual(confirmCalls[0].summary, {
    groupName: '财务内部群',
    isExternal: false,
    threadTitle: undefined,
    files: [
      { name: 'q4-summary.pdf', size: pdf1.length },
      { name: 'q4-appendix.pdf', size: pdf2.length },
    ],
    totalBytes: pdf1.length + pdf2.length,
  });

  const mainRetry = await call('send_group_message', {
    group_id: internalGroupId,
    attachment_refs: [mainRef1.attachment_ref, mainRef2.attachment_ref],
    as_teammate: true,
    idempotency_key: 'host-main-pdf-retry-1',
  });
  assert.equal(mainRetry.ok, true, JSON.stringify(mainRetry));
  assert.equal(mainRetry.group_id, internalGroupId);
  assert.equal(mainRetry.group_name, '财务内部群');
  assert.equal(mainRetry.author_actor_id, botActorId);
  assert.equal(mainRetry.attachments.length, 2);
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].actorId, botActorId);
  assert.deepEqual(postedMessages[0].body.content, [
    { type: 'media', mediaId: mainRetry.attachments[0].media_id, caption: 'q4-summary.pdf' },
    { type: 'media', mediaId: mainRetry.attachments[1].media_id, caption: 'q4-appendix.pdf' },
  ]);
  assert.equal(mediaPrepares.length, 3);
  assert.equal(mediaCompleted.length, 2);
  assert.ok(mediaPrepares.every(p => p.actorId === botActorId));

  const mainDup = await call('send_group_message', {
    group_id: internalGroupId,
    attachment_refs: [mainRef1.attachment_ref, mainRef2.attachment_ref],
    as_teammate: true,
    idempotency_key: 'host-main-pdf-retry-1',
  });
  assert.equal(mainDup.ok, true);
  assert.equal(mainDup.message_id, mainRetry.message_id);
  assert.equal(postedMessages.length, 1);

  const threadRef = await call('prepare_group_attachment', {
    group_id: internalGroupId,
    target_message_id: threadRootId,
    source: { kind: 'workspace', path: 'q4-summary.pdf' },
  });
  assert.equal(threadRef.ok, true, JSON.stringify(threadRef));
  assert.equal(threadRef.thread_root_id, threadRootId);

  const threadSent = await call('reply_group_thread', {
    group_id: internalGroupId,
    target_message_id: threadRootId,
    text: '已附上 Q4 汇总',
    attachment_refs: [threadRef.attachment_ref],
    as_teammate: true,
    idempotency_key: 'host-thread-pdf-1',
  });
  assert.equal(threadSent.ok, true, JSON.stringify(threadSent));
  assert.equal(threadSent.thread_root_id, threadRootId);
  assert.equal(threadSent.author_actor_id, botActorId);
  assert.equal(threadSent.attachments.length, 1);
  assert.equal(postedMessages.length, 2);
  assert.deepEqual(postedMessages[1].body.content, [
    { type: 'text', text: '已附上 Q4 汇总' },
    { type: 'media', mediaId: threadSent.attachments[0].media_id, caption: 'q4-summary.pdf' },
  ]);
  assert.deepEqual(confirmCalls.at(-1).summary, {
    groupName: '财务内部群',
    isExternal: false,
    threadTitle: 'Q4 财报复核',
    files: [{ name: 'q4-summary.pdf', size: pdf1.length }],
    totalBytes: pdf1.length,
  });
});
