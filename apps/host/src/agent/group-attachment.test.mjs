import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBotGroupLiveTaskCard } from '@cindy/maker-shared/botGroupChat';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { hostOutbound } from '../outbound.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostGroupEntry } from './group-entry.ts';
import { createHostToolService } from './host-tools.ts';

function parsePayload(result) {
  const text = result.content?.[0]?.type === 'text' ? result.content[0].text : '{}';
  return JSON.parse(text);
}

test('apps/host direct group attachments enforce external-group refusal and forced confirmation with real target summaries via host-tools', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-direct-att-')));
  const workingDir = path.join(root, 'workspace');
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(workingDir, { recursive: true });
  await fs.mkdir(profileDir, { recursive: true });
  const pdfBytes = Buffer.from('%PDF-1.4\nhost-direct-report\n');
  await fs.writeFile(path.join(workingDir, 'direct-report.pdf'), pdfBytes);

  const ownerId = 'owner-host-direct-att';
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
  const sessionId = 'host-direct-session';
  const botId = 'bot-nova-direct';
  const deviceId = 'device-host-direct';
  const selfId = randomUUID();
  const botActorId = randomUUID();
  const internalGroupId = randomUUID();
  const externalGroupId = randomUUID();
  const unmarkedGroupId = randomUUID();
  const threadRootId = randomUUID();
  const now = Date.now();

  setCurrentDbClient(db, ownerId);
  await db.drizzle.insert(sessions).values({
    id: sessionId,
    title: 'Direct Private Chat',
    workingDir,
    source: 'desktop',
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });

  const baseRoom = {
    kind: 'group',
    state: 'joined',
    role: 'owner',
    topic: '',
    description: '',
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
  const internalRoom = { ...baseRoom, id: internalGroupId, name: '研发内部群', external: false };
  const externalRoom = { ...baseRoom, id: externalGroupId, name: '客户外部群', external: true };
  const unmarkedRoom = { ...baseRoom, id: unmarkedGroupId, name: '未标记群' };
  const otherInternalRoom = { ...internalRoom, id: randomUUID(), name: '其他内部群' };
  const rooms = [internalRoom, otherInternalRoom, externalRoom, unmarkedRoom];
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
    title: '发版评审主题',
    content: [{ type: 'text', text: '把报告直接发在这个话题下。' }],
    origin: 'user',
    createdAt: '2026-12-01T10:01:00.000Z',
    deleted: false,
    threadRootId: null,
    replyCount: 0,
  };

  let mediaSeq = 0;
  let messageSeq = 200;
  const mediaPrepares = [];
  const postedMessages = [];
  t.mock.method(hostOutbound, 'outboundFetch', async (_url, _init, check) => {
    check?.();
    return new Response('', { status: 200 });
  });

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
      if (pathname === '/conversations') return rooms;
      const snapMatch = /^\/conversations\/([^/]+)\/snapshot$/.exec(pathname);
      if (snapMatch) {
        const room = rooms.find(r => r.id === snapMatch[1]);
        return { room, members, messages: snapMatch[1] === internalGroupId ? [rootMessage] : [], cursor: '10' };
      }
      const msgMatch = /^\/conversations\/([^/]+)\/messages\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && msgMatch) {
        if (msgMatch[1] === internalGroupId && msgMatch[2] === threadRootId) return rootMessage;
        throw new Error('NOT_FOUND');
      }
      const mediaMatch = /^\/conversations\/([^/]+)\/media$/.exec(pathname);
      if (method === 'POST' && mediaMatch) {
        const id = `host-direct-media-${++mediaSeq}`;
        mediaPrepares.push({ roomId: mediaMatch[1], actorId, id, ...body });
        return { id, uploadUrl: `https://upload.host.test/${id}` };
      }
      const completeMatch = /^\/conversations\/([^/]+)\/media\/([^/]+)\/complete$/.exec(pathname);
      if (method === 'POST' && completeMatch) return {};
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

  const confirmRequests = [];
  let allowConfirm = true;
  let onConfirmRequest;
  const mockSession = {
    id: sessionId,
    instanceId: 'inst-direct-1',
    isTurnRunning: () => true,
    getTurnGeneration: () => 1,
    getCurrentTurnOrigin: () => null,
    onStatusChange: () => () => {},
    runHostInteraction: async request => {
      confirmRequests.push(request);
      await onConfirmRequest?.(request);
      return { kind: 'permission', behavior: allowConfirm ? 'allow' : 'deny' };
    },
  };
  const confirmations = createHostConfirmations({ current: () => true });
  let liveGroupId;
  const toolService = createHostToolService({
    profileDir,
    ownerId,
    deviceId: () => deviceId,
    current: () => true,
    owner: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
    getGhost: () => null,
    getSession: id => (id === sessionId ? mockSession : undefined),
    confirmations,
    groupChat: {
      getService: () => entry.agentTools,
      readLiveGroupSource: sid => (sid === sessionId && liveGroupId ? { groupId: liveGroupId } : null),
    },
    taskActions: {
      input: () => ({
        key: 'host-direct-turn',
        boundary: 'active-turn',
        ownerInput: true,
        automatic: false,
      }),
    },
    t: key => key,
  });
  const helperProvider = toolService.providers.find(p => p.name === 'cindy_helper');
  assert.ok(helperProvider?.toHostTools);
  const helperRuntime = helperProvider.toHostTools({
    sessionId,
    sessionInstanceId: mockSession.instanceId,
    agentKind: 'pi',
    workingDir,
  });

  t.after(async () => {
    helperRuntime.close();
    toolService.close();
    confirmations.close();
    entry.dispose();
    clearCurrentDbClient(db);
    await db.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });

  const call = async (name, args) =>
    parsePayload(await helperRuntime.call(name, args));

  for (const blockedGroupId of [externalGroupId, unmarkedGroupId]) {
    const blockedMain = await call('send_group_message', {
      group_id: blockedGroupId,
      attachments: ['direct-report.pdf'],
    });
    assert.equal(blockedMain.ok, false, JSON.stringify(blockedMain));
    assert.equal(blockedMain.errorCode, 'EXTERNAL_GROUP', JSON.stringify(blockedMain));

    const blockedThread = await call('reply_group_thread', {
      group_id: blockedGroupId,
      target_message_id: threadRootId,
      attachments: ['direct-report.pdf'],
    });
    assert.equal(blockedThread.ok, false, JSON.stringify(blockedThread));
    assert.equal(blockedThread.errorCode, 'EXTERNAL_GROUP', JSON.stringify(blockedThread));
  }
  assert.equal(confirmRequests.length, 0);
  assert.equal(mediaPrepares.length, 0);
  assert.equal(postedMessages.length, 0);

  allowConfirm = false;
  const cancelled = await call('send_group_message', {
    group_id: internalGroupId,
    attachments: ['direct-report.pdf'],
  });
  assert.equal(cancelled.ok, false, JSON.stringify(cancelled));
  assert.equal(cancelled.errorCode, 'USER_CANCELLED', JSON.stringify(cancelled));
  assert.equal(confirmRequests.length, 1);
  assert.deepEqual(confirmRequests[0].metadata.attachmentSummary, {
    groupName: '研发内部群',
    isExternal: false,
    files: [{ name: 'direct-report.pdf', size: pdfBytes.length }],
    totalBytes: pdfBytes.length,
  });
  assert.equal(mediaPrepares.length, 0);
  assert.equal(postedMessages.length, 0);

  allowConfirm = true;
  const sentMain = await call('send_group_message', {
    group_id: internalGroupId,
    attachments: ['direct-report.pdf'],
  });
  assert.equal(sentMain.ok, true, JSON.stringify(sentMain));
  assert.equal(sentMain.group_id, internalGroupId);
  assert.equal(sentMain.group_name, '研发内部群');
  assert.equal(sentMain.attachments.length, 1);
  assert.equal(confirmRequests.length, 2);
  assert.equal(mediaPrepares.length, 1);
  assert.equal(postedMessages.length, 1);

  const sentThread = await call('reply_group_thread', {
    group_id: internalGroupId,
    target_message_id: threadRootId,
    text: '话题内附文件',
    attachments: ['direct-report.pdf'],
  });
  assert.equal(sentThread.ok, true, JSON.stringify(sentThread));
  assert.equal(sentThread.thread_root_id, threadRootId);
  assert.equal(confirmRequests.length, 3);
  assert.deepEqual(confirmRequests[2].metadata.attachmentSummary, {
    groupName: '研发内部群',
    isExternal: false,
    threadTitle: '发版评审主题',
    files: [{ name: 'direct-report.pdf', size: pdfBytes.length }],
    totalBytes: pdfBytes.length,
  });
  assert.equal(mediaPrepares.length, 2);
  assert.equal(postedMessages.length, 2);

  const plainExternal = await call('send_group_message', {
    group_id: externalGroupId,
    text: '外部群纯文字不受影响',
  });
  assert.equal(plainExternal.ok, true, JSON.stringify(plainExternal));
  assert.equal(confirmRequests.length, 3);
  assert.equal(postedMessages.length, 3);

  liveGroupId = internalGroupId;
  const sentViaLiveDefault = await call('send_group_message', {
    attachments: ['direct-report.pdf'],
  });
  assert.equal(sentViaLiveDefault.ok, true, JSON.stringify(sentViaLiveDefault));
  assert.equal(sentViaLiveDefault.group_id, internalGroupId);
  assert.equal(confirmRequests.length, 4);
  assert.equal(confirmRequests[3].metadata.attachmentSummary.groupName, '研发内部群');
  assert.equal(mediaPrepares.length, 3);
  assert.equal(postedMessages.length, 4);

  onConfirmRequest = async () => {
    await fs.writeFile(path.join(workingDir, 'direct-report.pdf'), Buffer.from('%PDF-1.4\ntampered-after-confirm\n'));
  };
  const swapped = await call('send_group_message', {
    group_id: internalGroupId,
    attachments: ['direct-report.pdf'],
  });
  onConfirmRequest = undefined;
  assert.equal(swapped.ok, false, JSON.stringify(swapped));
  assert.equal(swapped.errorCode, 'FILE_CHANGED', JSON.stringify(swapped));
  assert.equal(confirmRequests.length, 5);
  assert.equal(mediaPrepares.length, 3);
  assert.equal(postedMessages.length, 4);

  onConfirmRequest = async () => { liveGroupId = otherInternalRoom.id; };
  const changedGroup = await call('send_group_message', { attachments: ['direct-report.pdf'] });
  onConfirmRequest = undefined;
  assert.equal(changedGroup.errorCode, 'TARGET_MISMATCH', JSON.stringify(changedGroup));
  assert.equal(confirmRequests.length, 6);
  assert.equal(confirmRequests[5].metadata.attachmentSummary.groupName, internalRoom.name);
  assert.equal(mediaPrepares.length, 3);
  assert.equal(postedMessages.length, 4);

  allowConfirm = false;
  rootMessage.authorId = botActorId;
  rootMessage.author = { kind: 'bot', name: 'Nova' };
  delete rootMessage.title;
  rootMessage.content = [buildBotGroupLiveTaskCard({
    taskId: randomUUID(), deviceId, title: '发版清单', state: 'running', requesterName: 'Owner', botName: 'Nova',
  }, { task: '任务', untitled: '未命名', states: { running: '进行中' } })];
  const reply = () => call('reply_group_thread', {
    group_id: internalGroupId,
    target_message_id: threadRootId,
    attachments: ['direct-report.pdf'],
  });
  const taskReply = await reply();
  assert.equal(taskReply.errorCode, 'USER_CANCELLED', JSON.stringify(taskReply));
  assert.equal(confirmRequests.length, 7);
  assert.equal(confirmRequests[6].metadata.attachmentSummary.threadTitle, '发版清单');

  rootMessage.content = [];
  const untitledReply = await reply();
  assert.equal(untitledReply.errorCode, 'TARGET_MISMATCH', JSON.stringify(untitledReply));
  assert.equal(confirmRequests.length, 7);
  assert.equal(mediaPrepares.length, 3);
  assert.equal(postedMessages.length, 4);
});
