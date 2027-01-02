import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { ChatResponseError } from '../../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import type { Snapshot } from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { getSharp } from '../../../../desktop/src/main/utils/lazySharp.js';
import {
  buildCloudChatIdentity,
  createCloudChatRoomsCore,
  type CloudChatCallContext,
  type CloudChatRoomsPorts,
} from './cloudChatRoomsCore.js';

async function makePng(width = 4, height = 4): Promise<Buffer> {
  return getSharp()({
    create: { width, height, channels: 4, background: { r: 30, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
}

function makeFixture() {
  const selfId = randomUUID(), otherHumanId = randomUUID(), botLocalId = randomUUID(), botRemoteId = randomUUID();
  const assistantId = randomUUID(), groupId = randomUUID(), directId = randomUUID(), messageId = randomUUID();
  const executionId = randomUUID(), mediaId = randomUUID();

  const me = {
    actor: { id: selfId, externalId: 'owner-1', kind: 'human', name: 'Owner' },
    deviceId: 'dev-local',
    groupAssistantActorId: assistantId,
    capabilities: {
      conversationListStateVersion: 1, groupLifecycleVersion: 1, groupDissolveHide: 1, groupOwnerTransferLeave: 1,
      groupMemberAvatar: 1, groupAvatar: 1, messageReaders: 1, groupNotificationSettings: 1, groupMemberInvites: 1,
      groupMemberMentionAll: 1, groupMentionAudiences: 1, personalMentionHistory: 1, independentReplies: 1,
      groupPublicAddress: 1, groupThreadIndex: 1, groupBotReplyInThread: 1, groupTopicMode: 1, groupMessageDelete: 1,
      groupSlowmode: 1, groupTopicLock: 1, personalMask: 1, groupAssistant: 1, groupAssistantDevice: 1, groupJoinControl: 1,
    },
  };

  const actors = [
    { id: selfId, externalId: 'owner-1', kind: 'human', name: 'Owner', disabled: false, avatar: null, homeDeviceId: null },
    { id: botLocalId, externalId: 'bot-local', kind: 'bot', name: 'LocalBot', disabled: false, avatar: 'https://cdn.invalid/local.png', homeDeviceId: 'dev-local' },
    { id: botRemoteId, externalId: 'bot-remote', kind: 'bot', name: 'RemoteBot', disabled: false, avatar: null, homeDeviceId: 'dev-remote' },
  ];

  const baseSnapshot: Snapshot = {
    cursor: '10',
    room: {
      id: groupId, kind: 'group', name: 'Cloud Room', topic: 'Topic', description: 'Desc', state: 'joined', revision: 3,
      archived: false, dissolved_at: null, allow_member_invites: false, chat_mode: 'topic', public_address: null,
      response_mode: 'mentioned', speaking_mode: 'auto', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
    },
    members: [
      { id: selfId, kind: 'human', name: 'Owner', displayName: 'Owner', avatar: null, nickname: null, ownerName: 'Owner', ownerActorId: selfId, role: 'owner', state: 'joined', guestAccess: 'none', accessRevision: 1 },
      { id: otherHumanId, kind: 'human', name: 'Peer', displayName: 'Peer', avatar: null, nickname: null, ownerName: 'Peer', ownerActorId: otherHumanId, role: 'member', state: 'joined', guestAccess: 'none', accessRevision: 1 },
      { id: botLocalId, kind: 'bot', name: 'LocalBot', displayName: 'LocalBot', avatar: null, nickname: null, ownerName: 'Owner', ownerActorId: selfId, role: 'member', state: 'joined', guestAccess: 'chat', accessRevision: 1 },
      { id: assistantId, kind: 'bot', assistant: true, name: 'Assistant', displayName: 'Assistant', avatar: null, nickname: null, ownerName: 'Owner', ownerActorId: selfId, role: 'member', state: 'joined', guestAccess: 'tools', accessRevision: 1 },
    ],
    messages: [{
      id: messageId, seq: '7', authorId: selfId, author: { kind: 'human', name: 'Owner' }, origin: 'user',
      threadRootId: null, deleted: false, locked: false, revision: 1, createdAt: '2026-01-01T00:00:00.000Z',
      content: [{ type: 'text', text: 'hello' }],
    }],
    reads: [{ thread_key: 'main', read_seq: '2' }],
  };

  const calls: Array<{ route: string; method: string; body?: unknown; actorId?: string; singleDispatch?: boolean }> = [];
  const dispatched: Array<{ route: string; method: string; committed: boolean }> = [];
  const changed: string[] = [], subscribed: string[] = [], revokedShares: string[] = [];
  const cleanedUp: Array<{ groupId: string; reason: 'left' | 'dissolved' }> = [];
  const cancelledEdits: Array<{ groupId: string; messageId: string | null | undefined }> = [];
  const checkedLeases: Array<{ groupId: string; scope?: 'own' }> = [];
  const publishedAttachments: Array<{ groupId: string; attachments: Record<string, unknown> }> = [];
  const createdShares: Array<{ groupId: string; token: string; actor: string }> = [];
  const personalList = createConversationListState();

  const state = {
    held: false, ownerAlive: true, remoteOnline: true, localClaimable: true,
    localProfiles: [{ id: 'bot-local', status: 'active' }] as Array<{ id: string; status: string }>,
    handlers: new Map<string, (call: { route: string; method: string; body?: unknown; actorId?: string }) => unknown>(),
  };

  const shareId = 's'.repeat(32);
  const shareLink = `https://share.invalid/chat-invite/${shareId}`;
  const ports: CloudChatRoomsPorts = {
    async request<T>(route: string, signal: AbortSignal, method = 'GET', body?: unknown, actorId?: string,
      beforeHop?: () => void, _readOnly?: boolean, _prepareHop?: () => Promise<void> | void,
      beforeDispatch?: () => void, singleDispatch?: boolean): Promise<T> {
      signal.throwIfAborted();
      beforeHop?.();
      beforeDispatch?.();
      const entry = { route, method, body, actorId, singleDispatch };
      calls.push(entry);
      const handler = state.handlers.get(`${method} ${route}`) ?? state.handlers.get(route);
      if (handler) return await handler(entry) as T;
      if (method === 'GET' && route === `/conversations/${groupId}/snapshot`) return structuredClone(baseSnapshot) as T;
      if (method === 'GET' && route === `/conversations/${directId}/snapshot`) {
        return structuredClone({ ...baseSnapshot, room: { ...baseSnapshot.room, id: directId, kind: 'direct' } }) as T;
      }
      return {} as T;
    },
    shares: {
      chatInviteShareBase: () => 'https://share.invalid',
      async createChatInviteShare(roomId, token, actor, access) { access.assertWritable(); createdShares.push({ groupId: roomId, token, actor }); return shareLink; },
      async resolveChatInviteShare(id, access) { access.assertDeliveryCurrent(); if (id === shareId) return 'A'.repeat(43); throw new Error('INVITATION_NOT_FOUND'); },
      async notifyChatInviteRevoked(id, access) { access.assertWritable(); revokedShares.push(id); },
    },
    ossBaseUrl: () => 'https://oss.invalid',
    token: () => 'tok-synthetic',
    async outboundFetch(url, _init, beforeDispatch) {
      beforeDispatch?.();
      if (url.includes('/presign')) {
        return new Response(JSON.stringify({
          putUrl: 'https://bucket.invalid/avatar.png', publicUrl: 'https://cdn.invalid/uploaded-avatar.png', key: 'avatars/test.png', headers: {},
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(null, { status: 200 });
    },
    listCompanionDevices: async () => [{ deviceId: 'dev-remote', online: state.remoteOnline }],
    readLocalProfiles: async ids => state.localProfiles.filter(profile => ids.includes(profile.id)),
    companionCanClaim: () => state.localClaimable,
    personalList: () => personalList,
    async retryAttachment(_roomId, id, name, check) {
      check();
      return { id, name: name || 'file.txt', mimeType: 'text/plain', size: 12, category: 'file', path: '/tmp/file.txt', url: null };
    },
    onChanged: id => changed.push(id),
    onAttachmentsChanged: (id, attachments) => publishedAttachments.push({ groupId: id, attachments }),
    onCleanupDetachedRoom: async (id, reason) => { cleanedUp.push({ groupId: id, reason }); },
    onCancelMessageEdits: (id, msgId) => cancelledEdits.push({ groupId: id, messageId: msgId }),
    onCheckRoomLeases: (id, scope) => checkedLeases.push({ groupId: id, scope }),
    onSubscribeRoom: id => subscribed.push(id),
  };

  const core = createCloudChatRoomsCore(ports);
  const receiptController = new AbortController();

  function makeCtx(options: { room?: string; snapshot?: typeof baseSnapshot; personalMask?: boolean } = {}): CloudChatCallContext {
    const assertDelivery = (room?: string) => {
      if (!state.ownerAlive) throwIpcError('OWNER_CHANGED', 'Owner retired');
      if (options.room !== undefined && room !== options.room) throwIpcError('PERMISSION_DENIED', 'Wrong room');
    };
    const assertWritable = (room?: string) => {
      assertDelivery(room);
      if (state.held) throwIpcError('PRECONDITION_FAILED', 'Profile held');
    };
    const identity = buildCloudChatIdentity(me, actors);
    return {
      authority: {
        principal: 'owner-1:doc-1', requestId: randomUUID(), receiptLifetime: receiptController.signal,
        assertReadable: assertDelivery, assertDeliveryCurrent: assertDelivery, assertWritable,
      },
      revision: 'rev-3', signal: new AbortController().signal, document: 'doc-1',
      identity: options.personalMask === undefined ? identity : { ...identity, personalMask: options.personalMask },
      snapshot: options.snapshot ?? (options.room === groupId ? structuredClone(baseSnapshot) : undefined),
      canFinalize: () => { assertDelivery(options.room); return !state.held; },
      onDispatch(route, method) {
        const record = { route, method, committed: false };
        dispatched.push(record);
        return () => { record.committed = true; };
      },
    };
  }

  return {
    selfId, otherHumanId, botLocalId, botRemoteId, assistantId, groupId, directId, messageId, executionId, mediaId,
    shareId, shareLink, baseSnapshot, calls, changed, cleanedUp, cancelledEdits, checkedLeases, subscribed,
    publishedAttachments, revokedShares, createdShares, state, core, makeCtx,
  };
}

test('ownedBots returns active local and remote owned bots and excludes inactive local bots', async () => {
  const f = makeFixture();
  const ok = await f.core.ownedBots(f.makeCtx());
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.bots.map(b => b.actorId), [f.botLocalId, f.botRemoteId]);
    assert.equal(ok.bots[0]!.avatar, 'https://cdn.invalid/local.png');
    assert.equal(ok.bots[1]!.homeDeviceId, 'dev-remote');
  }

  f.state.localProfiles = [{ id: 'bot-local', status: 'archived' }];
  const filtered = await f.core.ownedBots(f.makeCtx());
  assert.equal(filtered.ok, true);
  if (filtered.ok) assert.deepEqual(filtered.bots.map(b => b.actorId), [f.botRemoteId]);
});

test('mask supports read during hold, offline companion detection, write idempotency, conflict, and RESULT_UNKNOWN', async () => {
  const f = makeFixture();
  const maskPayload = {
    settings: {
      companionId: f.botRemoteId, enabled: true, trigger: 'always' as const,
      start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' as const,
    },
    revision: 1,
    status: 'enabled' as const,
    manualRunning: false,
    self: { id: f.selfId, name: 'Owner', avatarUrl: null },
    companions: [{ id: f.botRemoteId, name: 'RemoteBot', avatarUrl: null }],
  };
  f.state.handlers.set(`GET /conversations/${f.groupId}/mask`, () => structuredClone(maskPayload));
  f.state.held = true;
  f.state.remoteOnline = false;
  const readDisabled = await f.core.mask(f.makeCtx({ room: f.groupId }), { groupId: f.groupId });
  assert.equal(readDisabled.ok, true);
  const readHeld = await f.core.mask(f.makeCtx({ room: f.groupId, personalMask: true }), { groupId: f.groupId });
  assert.equal(readHeld.ok, true);
  if (readHeld.ok) assert.equal(readHeld.state.status, 'offline');

  f.state.held = false;
  const writeDisabled = await f.core.mask(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId, action: { type: 'participate' }, operationId: randomUUID(),
  });
  assert.deepEqual(writeDisabled, { ok: false, errorCode: 'UNSUPPORTED_OPERATION' });

  f.state.remoteOnline = true;
  let postCount = 0;
  f.state.handlers.set(`POST /conversations/${f.groupId}/mask`, () => {
    postCount++;
    return { ...maskPayload, revision: 2 };
  });
  const opId = randomUUID();
  const first = await f.core.mask(f.makeCtx({ room: f.groupId, personalMask: true }), {
    groupId: f.groupId, action: { type: 'participate' }, operationId: opId,
  });
  const replay = await f.core.mask(f.makeCtx({ room: f.groupId, personalMask: true }), {
    groupId: f.groupId, action: { type: 'participate' }, operationId: opId,
  });
  assert.equal(first.ok, true);
  assert.equal(replay.ok, true);
  assert.equal(postCount, 1);
  assert.deepEqual(f.checkedLeases, [{ groupId: f.groupId, scope: 'own' }]);

  const conflict = await f.core.mask(f.makeCtx({ room: f.groupId, personalMask: true }), {
    groupId: f.groupId, action: { type: 'stop' }, operationId: opId,
  });
  assert.deepEqual(conflict, { ok: false, errorCode: 'OPERATION_CONFLICT' });

  const dropOp = randomUUID();
  let dropCalls = 0;
  f.state.handlers.set(`POST /conversations/${f.groupId}/mask`, () => {
    dropCalls++;
    throw new ChatResponseError('SERVER_ERROR', 503);
  });
  await assert.rejects(
    f.core.mask(f.makeCtx({ room: f.groupId, personalMask: true }), { groupId: f.groupId, action: { type: 'stop' }, operationId: dropOp }),
    error => isIpcError(error) && error.code === 'RESULT_UNKNOWN',
  );
  await assert.rejects(
    f.core.mask(f.makeCtx({ room: f.groupId, personalMask: true }), { groupId: f.groupId, action: { type: 'stop' }, operationId: dropOp }),
    error => isIpcError(error) && error.code === 'RESULT_UNKNOWN',
  );
  assert.equal(dropCalls, 1);
});

test('mentions handles read during hold, originalId lookup, readIds write, and post-commit hold receipt', async () => {
  const f = makeFixture();
  f.state.handlers.set(`GET /conversations/${f.groupId}/messages/${f.messageId}`, () => ({
    id: f.messageId, author: { id: f.selfId, kind: 'human', name: 'Owner' },
    deleted: false, content: [{ type: 'text', text: 'Original body' }],
  }));
  f.state.held = true;
  const orig = await f.core.mentions(f.makeCtx({ room: f.groupId }), { groupId: f.groupId, originalId: f.messageId });
  assert.equal(orig.ok, true);
  if (orig.ok) {
    assert.deepEqual(orig.original, { messageId: f.messageId, authorName: 'Owner', text: 'Original body', deleted: false });
  }

  f.state.held = false;
  let readPosts = 0;
  f.state.handlers.set(`POST /conversations/${f.groupId}/mentions/read`, () => {
    readPosts++;
    f.state.held = true;
    return {};
  });
  f.state.handlers.set(`GET /conversations/${f.groupId}/mentions?limit=100&scope=personal-unread`, () => ({
    messages: [{
      id: f.messageId, seq: '7', threadRootId: null, author: { name: 'Peer' },
      content: [{ type: 'text', text: '@Owner ping' }],
      reply: {
        maskAttribution: { companion: { id: f.botLocalId, name: 'LocalBot', avatarUrl: null } },
        content: [{ type: 'text', text: 'auto reply' }],
      },
    }],
    hasMore: false,
  }));
  const marked = await f.core.mentions(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId, readIds: [f.messageId], operationId: randomUUID(),
  });
  assert.equal(readPosts, 1);
  assert.equal(marked.ok, true);
  assert.equal(f.changed.length, 0);
  if (marked.ok) {
    assert.equal(marked.mentions.length, 1);
    assert.equal(marked.mentions[0]!.reply?.text, 'auto reply');
  }
});

test('createInvite, revokeInvite, acceptInvite, and react enforce permissions, idempotency, and error parity', async () => {
  const f = makeFixture();
  const token = 'A'.repeat(43);
  let issueCount = 0;
  f.state.handlers.set(`POST /conversations/${f.groupId}/invite-links`, () => {
    issueCount++;
    return { token, expiresAt: '2026-12-31T00:00:00.000Z', reusable: true };
  });
  const createId = randomUUID();
  const created = await f.core.createInvite(f.makeCtx({ room: f.groupId }), { groupId: f.groupId, clientId: createId });
  const createdReplay = await f.core.createInvite(f.makeCtx({ room: f.groupId }), { groupId: f.groupId, clientId: createId });
  assert.equal(created.ok, true);
  assert.deepEqual(createdReplay, created);
  assert.equal(issueCount, 1);
  assert.equal(f.createdShares.length, 1);

  const pubSnapshot = structuredClone(f.baseSnapshot);
  pubSnapshot.room.public_address = 'team-alpha';
  const pubInvite = await f.core.createInvite(f.makeCtx({ room: f.groupId, snapshot: pubSnapshot }), {
    groupId: f.groupId, clientId: randomUUID(),
  });
  assert.deepEqual(pubInvite, {
    ok: true, link: 'https://share.invalid/g/team-alpha', expiresAt: null, reusable: true, publicAddress: true,
  });

  const revokePub = await f.core.revokeInvite(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId, link: 'https://share.invalid/g/team-alpha', clientId: randomUUID(),
  });
  assert.deepEqual(revokePub, { ok: false, errorCode: 'INVALID_INPUT' });

  f.state.handlers.set(`POST /conversations/${f.groupId}/invite-links/revoke`, () => {
    throw new ChatResponseError('NOT_FOUND', 404);
  });
  const unsupported = await f.core.revokeInvite(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId, link: f.shareLink, clientId: randomUUID(),
  });
  assert.deepEqual(unsupported, { ok: false, errorCode: 'INVITE_REVOKE_UNSUPPORTED' });

  f.state.handlers.set(`POST /conversations/${f.groupId}/invite-links/revoke`, () => ({ revoked: true }));
  const revoked = await f.core.revokeInvite(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId, link: f.shareLink, clientId: randomUUID(),
  });
  assert.deepEqual(revoked, { ok: true, revoked: true });
  assert.deepEqual(f.revokedShares, [f.shareId]);

  f.state.handlers.set('POST /public-addresses/join', () => ({ groupId: f.groupId }));
  const joinedPublic = await f.core.acceptInvite(f.makeCtx(), {
    link: 'https://share.invalid/g/team-alpha', clientId: randomUUID(),
  });
  assert.deepEqual(joinedPublic, { ok: true, groupId: f.groupId });
  assert.deepEqual(f.subscribed, [f.groupId]);

  f.state.handlers.set('POST /invite-links/accept', () => ({ groupId: f.groupId }));
  const joinedLink = await f.core.acceptInvite(f.makeCtx(), {
    link: f.shareLink, clientId: randomUUID(),
  });
  assert.deepEqual(joinedLink, { ok: true, groupId: f.groupId });

  f.state.handlers.set(`POST /conversations/${f.groupId}/messages/${f.messageId}/reactions`, () => ({}));
  const reacted = await f.core.react(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId, messageId: f.messageId, emoji: '👍', present: true,
  });
  assert.deepEqual(reacted, { ok: true });
});

test('manage covers avatar sharp+OSS upload, dissolve, hide, leave, archive, direct read, retryAttachment, and cancelAssistantDeviceWait', async () => {
  const f = makeFixture();
  const png = await makePng();
  const base64 = png.toString('base64');

  const avatarRes = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'avatar', actorId: f.botLocalId, avatar: { type: 'set', data: base64, mimeType: 'image/png' } },
  });
  assert.deepEqual(avatarRes, { ok: true });
  assert.equal(f.calls.at(-1)?.route, `/conversations/${f.groupId}/nickname`);
  assert.equal((f.calls.at(-1)?.body as { avatar: string }).avatar, 'https://cdn.invalid/uploaded-avatar.png');

  const notOwned = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'avatar', actorId: f.otherHumanId, avatar: { type: 'reset' } },
  });
  assert.deepEqual(notOwned, { ok: false, errorCode: 'ACTOR_NOT_OWNED' });

  await assert.rejects(
    f.core.manage(f.makeCtx({ room: f.groupId }), {
      groupId: f.groupId,
      action: { type: 'groupAvatar', avatar: { type: 'set', data: 'not-valid-base64!!!', mimeType: 'image/png' } },
    }),
    error => isIpcError(error) && error.code === 'INVALID_PARAMS',
  );

  const groupAvatarRes = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'groupAvatar', avatar: { type: 'set', data: base64, mimeType: 'image/png' } },
  });
  assert.deepEqual(groupAvatarRes, { ok: true });
  assert.equal(f.calls.at(-1)?.method, 'PATCH');

  const directRead = await f.core.manage(f.makeCtx({ room: f.directId }), {
    groupId: f.directId,
    action: { type: 'read', messageId: f.messageId, conversationKind: 'direct' },
  });
  assert.deepEqual(directRead, { ok: true });
  assert.equal(f.calls.at(-1)?.route, `/conversations/${f.directId}/read`);

  const retryAtt = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'retryAttachment', mediaId: f.mediaId, name: 'spec.txt' },
  });
  assert.deepEqual(retryAtt, { ok: true });
  assert.equal(f.publishedAttachments.length, 1);

  f.state.handlers.set(`GET /conversations/${f.groupId}/executions`, () => [{
    id: f.executionId,
    bot_id: f.assistantId,
    requester_id: f.selfId,
    status: 'queued',
    source_message_id: f.messageId,
    run_epoch: 2,
  }]);
  const cancelWait = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'cancelAssistantDeviceWait', executionId: f.executionId },
  });
  assert.deepEqual(cancelWait, { ok: true });
  assert.deepEqual(f.cancelledEdits, [{ groupId: f.groupId, messageId: f.messageId }]);
  assert.ok(f.calls.some(call => call.route.includes(`/executions/${f.executionId}/control`)));

  const archived = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'archive', archived: true, expectedRevision: 3 },
  });
  assert.deepEqual(archived, { ok: true });
  assert.deepEqual(f.checkedLeases, [{ groupId: f.groupId, scope: undefined }]);

  f.state.handlers.set(`POST /conversations/${f.groupId}/dissolve`, () => ({
    revision: 4,
    dissolvedAt: '2026-01-02T00:00:00.000Z',
    dissolvedBy: f.selfId,
    listState: { conversationId: f.groupId, hidden: true, revision: 1 },
  }));
  const dissolved = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'dissolve', expectedRevision: 3 },
  });
  assert.deepEqual(dissolved, { ok: true, listState: { conversationId: f.groupId, hidden: true, revision: 1 } });
  assert.deepEqual(f.cleanedUp, [{ groupId: f.groupId, reason: 'dissolved' }]);

  const retryHidden = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'retryAttachment', mediaId: f.mediaId },
  });
  assert.deepEqual(retryHidden, { ok: false, errorCode: 'CONVERSATION_NOT_FOUND' });

  const left = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'member', actorId: f.selfId, action: 'leave' },
  });
  assert.deepEqual(left, { ok: true });
  assert.deepEqual(f.cleanedUp.at(-1), { groupId: f.groupId, reason: 'left' });
});

test('authority revocation mid-flight withholds reply and throws IPC error', async () => {
  const f = makeFixture();
  f.state.handlers.set(`POST /conversations/${f.groupId}/messages/${f.messageId}/reactions`, () => {
    f.state.ownerAlive = false;
    return {};
  });
  await assert.rejects(
    f.core.react(f.makeCtx({ room: f.groupId }), {
      groupId: f.groupId, messageId: f.messageId, emoji: '🔥', present: true,
    }),
    error => isIpcError(error) && error.code === 'OWNER_CHANGED',
  );
});

test('join-control request accept, join request management, withdraw without bound room, and org_members invite permission', async () => {
  const f = makeFixture();
  const requestId = randomUUID();
  const expiresAt = '2026-01-03T00:00:00.000Z';

  f.state.handlers.set('POST /invite-links/request', call => {
    const body = call.body as Record<string, unknown>;
    assert.equal(body.token, 'A'.repeat(43));
    assert.equal(body.note, 'please approve');
    assert.equal(typeof body.operationId, 'string');
    return { groupId: f.groupId, status: 'pending', requestId, expiresAt };
  });
  const pendingLink = await f.core.acceptInvite(f.makeCtx(), {
    link: f.shareLink,
    clientId: randomUUID(),
    mode: 'request',
    note: '  please approve  ',
  });
  assert.deepEqual(pendingLink, { ok: true, groupId: f.groupId, status: 'pending', requestId, expiresAt });
  assert.deepEqual(f.subscribed, []);

  f.state.handlers.set('POST /public-addresses/request', call => {
    const body = call.body as Record<string, unknown>;
    assert.equal(body.address, 'team-room');
    assert.equal(body.note, 'hello');
    assert.equal(typeof body.operationId, 'string');
    return { groupId: f.groupId, status: 'joined' };
  });
  const joinedPublic = await f.core.acceptInvite(f.makeCtx(), {
    link: 'https://share.invalid/g/team-room',
    clientId: randomUUID(),
    mode: 'request',
    note: 'hello',
  });
  assert.deepEqual(joinedPublic, { ok: true, groupId: f.groupId, status: 'joined' });
  assert.deepEqual(f.subscribed, [f.groupId]);

  f.state.handlers.set('POST /invite-links/request', () => ({ groupId: f.groupId }));
  const invalidStatus = await f.core.acceptInvite(f.makeCtx(), {
    link: f.shareLink,
    clientId: randomUUID(),
    mode: 'request',
  });
  assert.deepEqual(invalidStatus, { ok: false, errorCode: 'CHAT_RESPONSE_INVALID' });
  assert.deepEqual(f.subscribed, [f.groupId]);

  const oversizeNote = await f.core.acceptInvite(f.makeCtx(), {
    link: f.shareLink,
    clientId: randomUUID(),
    mode: 'request',
    note: 'x'.repeat(201),
  });
  assert.deepEqual(oversizeNote, { ok: false, errorCode: 'INVALID_INPUT' });

  f.changed.length = 0;
  f.state.handlers.set(`GET /conversations/${f.groupId}/join-requests?status=pending`, () => ({
    requests: [{
      id: requestId,
      groupId: f.groupId,
      status: 'pending',
      actorId: f.otherHumanId,
      displayName: 'Peer',
      avatarUrl: null,
      sourceKind: 'invite_link',
      note: 'please approve',
      createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt,
    }],
    hasMore: false,
    nextBefore: null,
  }));
  const listed = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'listJoinRequests' },
  });
  assert.equal(listed.ok, true);
  if (listed.ok) assert.equal(listed.joinRequests?.requests.length, 1);
  assert.deepEqual(f.changed, []);

  f.state.handlers.set(`POST /conversations/${f.groupId}/join-requests/${requestId}/decide`, () => ({
    decidedBy: f.selfId,
    finalStatus: 'approved',
    extraField: 'ignored',
  }));
  const decided = await f.core.manage(f.makeCtx({ room: f.groupId }), {
    groupId: f.groupId,
    action: { type: 'decideJoinRequest', requestId, decision: 'approve' },
  });
  assert.deepEqual(decided, { ok: true, decidedBy: f.selfId, finalStatus: 'approved' });
  assert.deepEqual(f.changed, [f.groupId]);

  let withdrawCalled = false;
  f.state.handlers.set(`DELETE /conversations/${f.groupId}/join-requests/mine`, () => {
    withdrawCalled = true;
    return {};
  });
  const withdrawn = await f.core.manage(f.makeCtx(), {
    groupId: f.groupId,
    action: { type: 'withdrawJoinRequest' },
  });
  assert.deepEqual(withdrawn, { ok: true });
  assert.equal(withdrawCalled, true);
  assert.deepEqual(f.changed, [f.groupId]);

  const externalMemberSnapshot: Snapshot = structuredClone(f.baseSnapshot);
  externalMemberSnapshot.room.allow_member_invites = true;
  externalMemberSnapshot.room.member_invite_permission = 'org_members';
  externalMemberSnapshot.members[0] = {
    ...externalMemberSnapshot.members[0]!,
    role: 'member',
    external: true,
  };
  const deniedInvite = await f.core.createInvite(f.makeCtx({ room: f.groupId, snapshot: externalMemberSnapshot }), {
    groupId: f.groupId,
    clientId: randomUUID(),
  });
  assert.deepEqual(deniedInvite, { ok: false, errorCode: 'ROLE_REQUIRED' });

  const orgMemberSnapshot: Snapshot = structuredClone(externalMemberSnapshot);
  orgMemberSnapshot.members[0] = { ...orgMemberSnapshot.members[0]!, external: false };
  f.state.handlers.set(`POST /conversations/${f.groupId}/invite-links`, () => ({
    token: 'B'.repeat(43),
    expiresAt,
    reusable: true,
  }));
  const allowedInvite = await f.core.createInvite(f.makeCtx({ room: f.groupId, snapshot: orgMemberSnapshot }), {
    groupId: f.groupId,
    clientId: randomUUID(),
  });
  assert.equal(allowedInvite.ok, true);
});
