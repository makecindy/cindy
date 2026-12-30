import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import {
  HOST_IPC_FAMILIES,
  findHostIpcEntry,
  hostIpcAccessForArgs,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { BOT_AVATAR_MAX_BYTES } from '../../../desktop/src/shared/botAvatarValue.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { CLOUD_CHAT_ROOM_CHANNELS } from '../agent/wave4/cloudChatRoomsCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createRoomFixture } from './wave4-group-rooms.fixture.js';

const FAMILY = 'wave4-cloud-windows';

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return getSharp()({
    create: { width: 4, height: 4, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();
}

function makeBlobUrl(seed: string): string {
  return `cindy-media://blobs/${createHash('sha256').update(seed).digest('hex')}.png`;
}

async function createD1Fixture(context: TestContext, mode: 'cloud' | 'local' = 'cloud') {
  const t = lifoCleanup(context);
  const directId = randomUUID();
  const executionId = randomUUID();
  const assistantId = randomUUID();
  const avatarPng = await makePng(30, 150, 240);
  const groupAvatarPng = await makePng(230, 100, 40);
  const publicAvatarPng = await makePng(40, 210, 110);
  const shareId = 'd'.repeat(32);
  const shareLink = `https://share.invalid/chat-invite/${shareId}`;
  const ossUploads: Array<{ url: string; method?: string }> = [];
  const shareRevoked: string[] = [];
  const presignGets: string[] = [];
  const deletedKeys: string[] = [];
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));

  const d1 = {
    mainRead: '1',
    selfRole: 'owner' as 'owner' | 'member',
    roomArchived: false,
    roomDissolvedAt: null as string | null,
    pendingRoomId: randomUUID(),
    joinRequestId: randomUUID(),
    applicantActorId: randomUUID(),
    peerCloseEpoch: 0,
    provideCloseEpoch: true,
    remoteResponder: null as ((peer: string, url: string) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string } }>) | null,
    onDeleteCheck: null as ((key: string, opts: { beforeDispatch?: () => void; authAdmission?: () => boolean }) => void) | null,
    ossServerBase: '',
  };

  let chunkedHandler: ((reqUrl: string, res: import('node:http').ServerResponse) => void) | null = null;
  const ossServer = createServer((req, res) => {
    if (chunkedHandler) { chunkedHandler(req.url ?? '/', res); return; }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(avatarPng.byteLength) });
    res.end(avatarPng);
  });
  ossServer.listen(0, '127.0.0.1');
  await once(ossServer, 'listening');
  t.after(() => {
    ossServer.closeAllConnections();
    return new Promise<void>(resolve => ossServer.close(() => resolve()));
  });
  d1.ossServerBase = `http://127.0.0.1:${(ossServer.address() as import('node:net').AddressInfo).port}`;

  const invokeRemoteWorker = async (
    peer: string,
    _channel: string,
    args: unknown[],
    check?: () => void,
  ) => {
    check?.();
    const url = (args[0] as { url: string }).url;
    const reply = d1.remoteResponder ? await d1.remoteResponder(peer, url) : { ok: false, error: { code: 'NOT_FOUND' } };
    check?.();
    return reply;
  };
  const liveDeviceLink = {
    listCompanionDevices: async () => [{ deviceId: 'away', online: true }],
    invokeRemoteWorker,
    getRemoteLinkCloseEpoch: () => d1.peerCloseEpoch,
  };
  const deviceLinkWithoutEpoch = {
    listCompanionDevices: async () => [{ deviceId: 'away', online: true }],
    invokeRemoteWorker,
  };

  const rolesMap = new Map<string, { roles: ReturnType<typeof createHostWindowRoles>; sender: object; frame: object }>();
  const f = await createRoomFixture(context, (instanceId, parent) => {
    announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, parent);
  }, (role, deny) => {
    const frame = { parent: null, isDestroyed: () => false, url: `file:///index.html${role === 'secondary' ? '?secondaryWindow=1' : ''}`, send: deny };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const winObj = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => (role === 'main' ? winObj : null),
      fromSender: () => winObj,
      secondary: () => role === 'secondary',
      trusted: candidate => candidate === winObj,
      shell: address => address === 'file:///index.html',
    });
    rolesMap.set(role, { roles, sender, frame });
    return {
      ready: port => roles.ready(port),
      open(doc, stream, owner, born) {
        roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, doc);
        const proof = roles.open(doc.id, doc.abort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
        assert.ok(proof?.metadata);
        return proof.metadata;
      },
    };
  }, {
    family: FAMILY,
    mode,
    allowExecutorWarn: true,
    extraEndpoints: { ossApiBaseUrl: 'https://oss.invalid', shareBaseUrl: 'https://share.invalid', deviceLinkApiBaseUrl: 'https://dl.invalid' },
    onLog(event) {
      if (event.outcome === 'result_mismatch') mismatches.push(event.outcome);
    },
    deviceLink: () => (d1.provideCloseEpoch ? liveDeviceLink : deviceLinkWithoutEpoch),
    customizeThird: base => ({
      ...base,
      reads: {
        ...base.reads,
        shares: {
          chatInviteShareBase: () => 'https://share.invalid',
          async createChatInviteShare(_roomId, _tok, _actor, access) { access.assertWritable(); return shareLink; },
          async resolveChatInviteShare(id, access) { access.assertDeliveryCurrent(); if (id === shareId) return 'B'.repeat(43); throw new Error('INVITATION_NOT_FOUND'); },
          async notifyChatInviteRevoked(id, access) { access.assertWritable(); shareRevoked.push(id); },
        },
      },
      cloudChat: {
        ...base.cloudChat!,
        async outboundFetch(url, init, beforeDispatch) {
          beforeDispatch?.();
          ossUploads.push({ url, method: init.method });
          if (url.includes('/presign')) {
            return new Response(JSON.stringify({
              putUrl: 'https://bucket.invalid/d1-avatar.png', publicUrl: 'https://cdn.invalid/d1-avatar.png', key: 'avatars/d1-avatar.png', headers: {},
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          return new Response(null, { status: 200 });
        },
      },
      companionAvatar: {
        ...base.companionAvatar!,
        async guardedFetch({ url }) {
          return {
            response: new Response(new Uint8Array(publicAvatarPng), {
              status: 200, headers: { 'content-type': 'image/png', 'content-length': String(publicAvatarPng.byteLength) },
            }),
            finalUrl: url,
            async release() {},
          };
        },
      },
    }),
    dispatchExtra({ url, route, method, body, options, groupId, self, person, bots, topicRoot }) {
      if (url === '/api/device-link/media/presign-get') {
        options.beforeDispatch?.();
        const key = String(body?.key ?? '');
        presignGets.push(key);
        return { getUrl: `${d1.ossServerBase}/${encodeURIComponent(key)}`, expiresAt: '2026-12-31T00:00:00.000Z' };
      }
      if (url === '/api/device-link/media' && method === 'DELETE') {
        const key = String(body?.key ?? '');
        d1.onDeleteCheck?.(key, options);
        options.beforeDispatch?.();
        deletedKeys.push(key);
        return { deleted: true };
      }
      if (route === '/me') {
        return {
          actor: person, deviceId: 'device', groupAssistantActorId: assistantId,
          capabilities: {
            companionHome: true, workAvailabilityVersion: 1, workNotificationsVersion: 1, independentReplies: 1,
            groupDiscussionParity: 1, conversationListStateVersion: 1, groupLifecycleVersion: 1, groupDissolveHide: 1,
            groupOwnerTransferLeave: 1, groupMemberAvatar: 1, groupAvatar: 1, messageReaders: 1, groupNotificationSettings: 1,
            groupMemberInvites: 1, groupMemberMentionAll: 1, groupMentionAudiences: 1, personalMentionHistory: 1,
            groupPublicAddress: 1, groupThreadIndex: 1, groupBotReplyInThread: 1, groupTopicMode: 1, groupMessageDelete: 1,
            groupSlowmode: 1, groupTopicLock: 1, personalMask: 1, groupAssistant: 1, groupAssistantDevice: 1, groupJoinControl: 1,
          },
        };
      }
      const makeMembers = () => [
        { ...person, ownerActorId: self, role: d1.selfRole, state: 'joined', guestAccess: 'none', accessRevision: 1 },
        ...bots.map(b => ({ ...b, ownerActorId: self, role: 'member', state: 'joined', guestAccess: 'chat', accessRevision: 1 })),
        { id: assistantId, externalId: 'asst', kind: 'bot', assistant: true, name: 'Assistant', ownerActorId: self, role: 'member', state: 'joined', guestAccess: 'tools', accessRevision: 1 },
      ];
      if (route === `/conversations/${groupId}/snapshot` || route === `/conversations/${directId}/snapshot`) {
        const isDirect = route.includes(directId);
        return {
          room: {
            id: isDirect ? directId : groupId, kind: isDirect ? 'direct' : 'group', name: 'Cloud Group', state: 'joined',
            revision: 2, archived: d1.roomArchived, dissolved_at: d1.roomDissolvedAt, allow_member_invites: false,
            chat_mode: 'topic', public_address: null, response_mode: 'mentioned', speaking_mode: 'auto', created_at: topicRoot.createdAt,
          },
          members: makeMembers(),
          messages: [{ ...topicRoot, seq: isDirect ? topicRoot.seq : '5', deleted: false, locked: false }],
          cursor: '5',
          reads: [{ thread_key: 'main', read_seq: d1.mainRead }],
        };
      }
      if (route === `/conversations/${groupId}/mask`) {
        options.beforeDispatch?.();
        return {
          settings: { companionId: bots[0]!.id, enabled: true, trigger: 'always', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual' },
          revision: method === 'POST' ? 2 : 1, status: 'enabled', manualRunning: false,
          self: { id: self, name: 'Human', avatarUrl: null }, companions: [{ id: bots[0]!.id, name: 'one', avatarUrl: null }],
        };
      }
      if (route === `/conversations/${groupId}/mentions/read` || route === `/conversations/${groupId}/messages/${topicRoot.id}/reactions`
        || route === `/conversations/${groupId}/nickname` || route === `/conversations/${groupId}` || route === `/conversations/${directId}/read`
        || route.includes(`/executions/${executionId}/control`) || route === `/conversations/${groupId}/notification-settings`) {
        options.beforeDispatch?.();
        return {};
      }
      if (route.startsWith(`/conversations/${groupId}/mentions?`)) return { messages: [{ ...topicRoot, reply: null }], hasMore: false };
      if (route === `/conversations/${groupId}/invite-links`) { options.beforeDispatch?.(); return { token: 'B'.repeat(43), expiresAt: '2026-12-31T00:00:00.000Z', reusable: true }; }
      if (route === `/conversations/${groupId}/invite-links/revoke`) { options.beforeDispatch?.(); return { revoked: true }; }
      if (route === '/invite-links/accept' || route === '/public-addresses/join') { options.beforeDispatch?.(); return { groupId }; }
      if (route === '/invite-links/request' || route === '/public-addresses/request') {
        options.beforeDispatch?.();
        return { groupId: d1.pendingRoomId, status: 'pending', requestId: d1.joinRequestId, expiresAt: '2026-12-31T00:00:00.000Z' };
      }
      if (route.startsWith(`/conversations/${groupId}/join-requests?`) && method === 'GET') {
        return {
          requests: [{
            id: d1.joinRequestId,
            groupId,
            status: 'pending',
            actorId: d1.applicantActorId,
            displayName: 'Pending Applicant',
            avatarUrl: null,
            external: true,
            sourceKind: 'invite_link',
            note: 'hello',
            createdAt: '2026-12-20T00:00:00.000Z',
            expiresAt: '2026-12-31T00:00:00.000Z',
          }],
          hasMore: false,
          nextBefore: null,
        };
      }
      if (route === `/conversations/${groupId}/join-requests/${d1.joinRequestId}/decide` && method === 'POST') {
        options.beforeDispatch?.();
        return { decidedBy: self, finalStatus: 'approved', room: { id: groupId } };
      }
      if (route === `/conversations/${d1.pendingRoomId}/join-requests/mine` && method === 'DELETE') {
        options.beforeDispatch?.();
        return { finalStatus: 'withdrawn' };
      }
      if (route === `/conversations/${groupId}/executions`) return [{ id: executionId, bot_id: assistantId, requester_id: self, status: 'queued', source_message_id: topicRoot.id, run_epoch: 1 }];
      if (route === `/conversations/${groupId}/list-state`) { options.beforeDispatch?.(); return { conversationId: groupId, hidden: true, revision: 1 }; }
      if (route.startsWith('/conversation-list-state')) return [];
      return undefined;
    },
  });

  async function openProxyWindow(role: 'main' | 'secondary' = 'main') {
    const win = await f.window(role);
    await win.start();
    const { roles, sender, frame } = rolesMap.get(role)!;
    const proxy = createHostIpcProxy({
      baseUrl: f.baseUrl, token: f.token, instanceId: f.instance, windows: roles,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      applyAuthState() {}, modelConnection: () => win.stream,
    });
    const proxyAbort = new AbortController();
    t.after(() => proxyAbort.abort());
    const proxyDocId = `${Date.now().toString(16).padStart(12, '0').slice(0, 8)}-${Date.now().toString(16).padStart(12, '0').slice(8)}-7${randomUUID().slice(15)}`;
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, { id: proxyDocId, abort: proxyAbort });
    const proxyDoc = { id: proxyDocId, signal: proxyAbort.signal };
    return {
      ...win,
      proxyCall: <T>(channel: string, args: unknown[] = []) => proxy.invoke(findHostIpcEntry(channel)!, args, proxyDoc) as Promise<T>,
    };
  }

  return {
    ...f, directId, executionId, avatarPng, groupAvatarPng, shareId, shareLink,
    ossUploads, shareRevoked, presignGets, deletedKeys, d1, openProxyWindow,
    setChunkedHandler(handler: typeof chunkedHandler) { chunkedHandler = handler; },
  };
}

test('contract registry mounts all 10 D1 keys in wave4-cloud-windows and leaves maker:bot-group:get to the group rooms family', () => {
  const familyEntries = HOST_IPC_FAMILIES[FAMILY];
  for (const channel of CLOUD_CHAT_ROOM_CHANNELS) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry && familyEntries.some(item => item.channel === channel));
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.sender, 'trusted-app-renderer');
    assert.deepEqual(entry.audience, ['local']);
  }
  assert.equal(familyEntries.some(item => item.channel === 'maker:bot-group:get'), false);
  assert.ok(HOST_IPC_FAMILIES['wave4-group-rooms'].some(item => item.channel === 'maker:bot-group:get'));
  assert.equal(hostIpcAccessForArgs(findHostIpcEntry('maker:chat-server:mask')!, [{ groupId: randomUUID() }]), 'read');
  assert.equal(hostIpcAccessForArgs(findHostIpcEntry('maker:chat-server:mask')!, [{ groupId: randomUUID(), action: { type: 'stop' }, operationId: 'op' }]), 'write');
  assert.equal(hostIpcAccessForArgs(findHostIpcEntry('maker:chat-server:mentions')!, [{ groupId: randomUUID() }]), 'read');
  assert.equal(hostIpcAccessForArgs(findHostIpcEntry('maker:chat-server:mentions')!, [{ groupId: randomUUID(), readIds: [randomUUID()], operationId: 'op' }]), 'write');
  assert.equal(hostIpcAccessForArgs(findHostIpcEntry('maker:companion-avatar:resolve')!, [{ avatar: 'https://a.invalid/1.png', fetch: false }]), 'read');
  assert.equal(hostIpcAccessForArgs(findHostIpcEntry('maker:companion-avatar:resolve')!, [{ avatar: 'https://a.invalid/1.png', fetch: true }]), 'write');
});

test('all 10 mounted D1 channels succeed end-to-end through Desktop proxy, HTTP/SSE, Ed25519 proof, and hold boundaries', async t => {
  const f = await createD1Fixture(t, 'cloud');
  const win = await f.openProxyWindow('main');

  assert.deepEqual(await win.proxyCall('maker:chat-server:status'), { enabled: true, connected: true });
  const bots = await win.proxyCall<{ ok: true; bots: Array<{ actorId: string }> }>('maker:chat-server:ownedBots');
  assert.deepEqual(bots.bots.map(b => b.actorId), f.bots.map(b => b.id));
  const maskRead = await win.proxyCall<{ ok: true; state: { status: string } }>('maker:chat-server:mask', [{ groupId: f.groupId }]);
  assert.equal(maskRead.state.status, 'enabled');
  assert.deepEqual(await win.proxyCall('maker:chat-server:mask', [{ groupId: f.groupId, action: { type: 'stop' }, operationId: randomUUID() }]), { ok: false, errorCode: 'UNSUPPORTED_OPERATION' });
  const mentionsRead = await win.proxyCall<{ ok: true; mentions: Array<{ messageId: string }> }>('maker:chat-server:mentions', [{ groupId: f.groupId }]);
  assert.equal(mentionsRead.mentions[0]?.messageId, f.rootId);
  assert.equal((await win.proxyCall<{ ok: true }>('maker:chat-server:mentions', [{ groupId: f.groupId, readIds: [f.rootId], operationId: randomUUID() }])).ok, true);
  assert.deepEqual(await win.proxyCall('maker:chat-server:react', [{ groupId: f.groupId, messageId: f.rootId, emoji: '🚀', present: true }]), { ok: true });

  const created = await win.proxyCall<{ ok: true; link: string }>('maker:chat-server:createInvite', [{ groupId: f.groupId, clientId: randomUUID() }]);
  assert.equal(created.link, f.shareLink);
  assert.deepEqual(await win.proxyCall('maker:chat-server:revokeInvite', [{ groupId: f.groupId, link: created.link, clientId: randomUUID() }]), { ok: true, revoked: true });
  assert.deepEqual(f.shareRevoked, [f.shareId]);
  assert.deepEqual(await win.proxyCall('maker:chat-server:acceptInvite', [{ link: created.link, clientId: randomUUID() }]), { ok: true, groupId: f.groupId });

  assert.deepEqual(await win.proxyCall('maker:chat-server:manage', [{
    groupId: f.groupId, action: { type: 'avatar', actorId: f.bots[0]!.id, avatar: { type: 'set', data: new Uint8Array(f.avatarPng), mimeType: 'image/png' } },
  }]), { ok: true });
  assert.ok(f.ossUploads.some(upload => upload.url.includes('/presign')));
  assert.deepEqual(await win.proxyCall('maker:chat-server:manage', [{
    groupId: f.groupId, action: { type: 'groupAvatar', avatar: { type: 'set', data: new Uint8Array(f.groupAvatarPng), mimeType: 'image/png' } },
  }]), { ok: true });
  assert.deepEqual(await win.proxyCall('maker:chat-server:manage', [{
    groupId: f.directId, action: { type: 'read', messageId: f.rootId, conversationKind: 'direct' },
  }]), { ok: true });
  assert.deepEqual(await win.proxyCall('maker:chat-server:manage', [{
    groupId: f.groupId, action: { type: 'cancelAssistantDeviceWait', executionId: f.executionId },
  }]), { ok: true });

  const resolvedAvatar = await win.proxyCall<string | null>('maker:companion-avatar:resolve', [{ avatar: 'https://avatars.invalid/d1-e2e.png', fetch: true }]);
  assert.ok(resolvedAvatar && resolvedAvatar.startsWith('cindy-media://blobs/'));

  f.state.held = true;
  f.state.generation++;
  assert.equal((await win.call('maker:chat-server:status')).status, 200);
  assert.equal((await win.call('maker:chat-server:ownedBots')).status, 200);
  assert.equal((await win.call('maker:chat-server:mask', [{ groupId: f.groupId }])).status, 200);
  assert.equal((await win.call('maker:chat-server:mentions', [{ groupId: f.groupId }])).status, 200);
  const avatarReadHeld = await win.call('maker:companion-avatar:resolve', [{ avatar: 'https://avatars.invalid/d1-e2e.png', fetch: false }]);
  assert.equal(avatarReadHeld.status, 200);
  assert.equal(avatarReadHeld.body.result, resolvedAvatar);
  assert.equal((await win.call('maker:chat-server:mask', [{ groupId: f.groupId, action: { type: 'stop' }, operationId: randomUUID() }])).status, 409);
  assert.equal((await win.call('maker:companion-avatar:resolve', [{ avatar: 'https://avatars.invalid/d1-held-new.png', fetch: true }])).status, 409);

  f.state.held = false;
  f.state.generation++;
  f.d1.roomArchived = true;
  assert.deepEqual((await win.call('maker:chat-server:manage', [{ groupId: f.groupId, action: { type: 'archive', archived: false, expectedRevision: 2 } }])).body.result, { ok: true });
  f.d1.roomDissolvedAt = '2026-01-02T00:00:00.000Z';
  assert.equal((await win.call('maker:chat-server:manage', [{ groupId: f.groupId, action: { type: 'hide' } }])).body.result.ok, true);
});

test('real services.ts remoteTransport enforces capability, bounded streaming, temporary ossKey scope, and guarded DELETE across revocations', async t => {
  const f = await createD1Fixture(t, 'cloud');
  const win = await f.openProxyWindow('main');
  const okKey = `cindy/device-link/${f.ownerId}/real-temp-ok.png`;
  f.d1.remoteResponder = async () => ({ ok: true, result: { ossKey: okKey, mimeType: 'image/png', size: f.avatarPng.byteLength } });

  const resolved = await win.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-oss-ok'), deviceId: 'peer-1', fetch: true }]);
  assert.equal(resolved.status, 200);
  assert.ok(typeof resolved.body.result === 'string' && resolved.body.result.startsWith('cindy-media://blobs/'));
  assert.deepEqual(f.presignGets, [okKey]);
  assert.deepEqual(f.deletedKeys, [okKey]);

  f.d1.remoteResponder = async () => ({ ok: true, result: { ossKey: 'cindy/device-link/other-owner/foreign.png', mimeType: 'image/png', size: 16 } });
  const foreignRes = await win.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-foreign'), deviceId: 'peer-1', fetch: true }]);
  assert.equal(foreignRes.status, 403);
  assert.deepEqual(f.presignGets, [okKey]);
  assert.deepEqual(f.deletedKeys, [okKey]);

  const oversizeKey = `cindy/device-link/${f.ownerId}/real-oversize.png`;
  let chunksWritten = 0;
  f.setChunkedHandler((_reqUrl, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    const chunk = Buffer.alloc(Math.floor(BOT_AVATAR_MAX_BYTES / 2) + 64, 0x42);
    const writeNext = () => {
      if (res.destroyed || chunksWritten >= 6) { res.end(); return; }
      chunksWritten++;
      res.write(chunk, () => { setImmediate(writeNext); });
    };
    writeNext();
  });
  f.d1.remoteResponder = async () => ({ ok: true, result: { ossKey: oversizeKey, mimeType: 'image/png' } });
  const oversizeRes = await win.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-oversize'), deviceId: 'peer-1', fetch: true }]);
  assert.equal(oversizeRes.status, 200);
  assert.equal(oversizeRes.body.result, null);
  assert.ok(chunksWritten < 6, `expected early stream abort, wrote ${chunksWritten} chunks`);
  assert.deepEqual(f.deletedKeys, [okKey, oversizeKey]);

  f.setChunkedHandler(null);
  const preDeleteKey = `cindy/device-link/${f.ownerId}/real-pre-delete-revoke.png`;
  let authAdmittedOnDelete: boolean | undefined;
  f.d1.remoteResponder = async () => ({ ok: true, result: { ossKey: preDeleteKey, mimeType: 'image/png' } });
  f.d1.onDeleteCheck = (key, opts) => {
    if (key === preDeleteKey) {
      f.d1.peerCloseEpoch++;
      authAdmittedOnDelete = opts.authAdmission?.();
    }
  };
  const preDeleteRes = await win.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-pre-delete'), deviceId: 'peer-1', fetch: true }]);
  assert.notEqual(preDeleteRes.status, 200);
  assert.equal(authAdmittedOnDelete, false);
  assert.deepEqual(f.deletedKeys, [okKey, oversizeKey]);
  f.d1.onDeleteCheck = null;

  f.services.account.authenticated = false;
  const unauthRes = await win.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-unauth'), deviceId: 'peer-1', fetch: true }]);
  assert.equal(unauthRes.status, 403);
  f.services.account.authenticated = true;

  f.d1.provideCloseEpoch = false;
  const noEpochRes = await win.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-no-epoch'), deviceId: 'peer-1', fetch: true }]);
  assert.equal(noEpochRes.status, 403);
  f.d1.provideCloseEpoch = true;

  const retiredWin = await f.openProxyWindow('main');
  const retiredKey = `cindy/device-link/${f.ownerId}/real-win-retire.png`;
  const streamStarted = Promise.withResolvers<void>();
  const releaseChunk = Promise.withResolvers<void>();
  f.setChunkedHandler((_reqUrl, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.write(f.avatarPng.subarray(0, 8));
    streamStarted.resolve();
    void releaseChunk.promise.then(() => {
      if (!res.destroyed) res.end(f.avatarPng.subarray(8));
    });
  });
  f.d1.remoteResponder = async () => ({ ok: true, result: { ossKey: retiredKey, mimeType: 'image/png' } });
  const pendingRetire = retiredWin.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('real-win-retire'), deviceId: 'peer-1', fetch: true }]);
  await streamStarted.promise;
  await retiredWin.retire();
  releaseChunk.resolve();
  const retiredRes = await pendingRetire;
  assert.notEqual(retiredRes.status, 200);
  assert.deepEqual(f.deletedKeys, [okKey, oversizeKey]);
  f.setChunkedHandler(null);
});

test('non-manager permissions, device rejection, WS demotion, account switch, and local mode boundaries hold', async t => {
  const f = await createD1Fixture(t, 'cloud');
  f.d1.selfRole = 'member';
  const win = await f.openProxyWindow('main');

  const read = { groupId: f.groupId, action: { type: 'read', messageId: f.rootId, readSeq: '5' } };
  assert.deepEqual(await win.proxyCall('maker:chat-server:manage', [read]), { ok: true });
  assert.deepEqual(f.writes, [{ operationId: `read-main:${f.groupId}:5`, readSeq: '5' }]);
  f.d1.mainRead = '5';
  assert.deepEqual(await win.proxyCall('maker:chat-server:manage', [read]), { ok: true });
  assert.equal(f.writes.length, 1);
  assert.deepEqual((await win.call('maker:chat-server:manage', [{ groupId: f.groupId, action: { type: 'notifications', mode: 'mentions' } }])).body.result, { ok: true });
  assert.equal((await win.call('maker:chat-server:manage', [{ groupId: f.groupId, action: { type: 'update', name: 'Hijack', topic: '', description: '', expectedRevision: 2 } }])).status, 403);
  assert.equal((await win.post('maker:chat-server:status', { args: [] }, 'unregistered-doc')).status, 403);
  assert.equal((await f.device('maker:chat-server:status', {
    ...win.headers, 'x-cindy-ipc-document': win.doc.id, 'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry('maker:chat-server:status')!),
  }, { args: [], owner: getActiveDataOwnerPushStamp(), documentTicket: win.ticket })).status, 403);

  f.d1.selfRole = 'owner';
  f.hooks.after = () => { f.revoke(true); };
  assert.notEqual((await win.call('maker:chat-server:react', [{ groupId: f.groupId, messageId: f.rootId, emoji: '👀', present: true }])).status, 200);
  f.hooks.after = () => { configureHostOwner({ userDataDir: f.profile, ownerId: 'other-account', mode: 'cloud' }); };
  const switched = await win.call('maker:chat-server:react', [{ groupId: f.groupId, messageId: f.rootId, emoji: '⚡', present: true }]);
  assert.notEqual(switched.status, 200);
  assert.equal(switched.body.result, undefined);

  const localF = await createD1Fixture(t, 'local');
  const localWin = await localF.openProxyWindow('main');
  assert.deepEqual((await localWin.call('maker:chat-server:status')).body.result, { enabled: false, connected: false });
  assert.equal((await localWin.call('maker:companion-avatar:resolve', [{ avatar: makeBlobUrl('local-remote-denied'), deviceId: 'peer-1', fetch: true }])).status, 403);
  const localResolved = await localWin.call('maker:companion-avatar:resolve', [{ avatar: 'https://avatars.invalid/local-e2e.png', fetch: true }]);
  assert.equal(localResolved.status, 200);
  assert.ok(typeof localResolved.body.result === 'string' && localResolved.body.result.startsWith('cindy-media://blobs/'));
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    assert.ok(slow && slow.first.some(ms => ms > 0), 'expected positive slow-fs business delay');
    t.diagnostic(`slow-fs rooms seed=${slow.seed} ops=${slow.first.length} max=${Math.max(...slow.first)}ms`);
  }
});

test('join-control Host IPC workflows succeed end-to-end with strict result contracts and non-member withdrawal', async t => {
  const f = await createD1Fixture(t, 'cloud');
  const win = await f.openProxyWindow('main');

  const requested = await win.proxyCall<{ ok: true; groupId: string; status?: string; requestId?: string; expiresAt?: string | null }>(
    'maker:chat-server:acceptInvite',
    [{ link: f.shareLink, clientId: randomUUID(), mode: 'request', note: 'hello team' }],
  );
  assert.deepEqual(requested, {
    ok: true,
    groupId: f.d1.pendingRoomId,
    status: 'pending',
    requestId: f.d1.joinRequestId,
    expiresAt: '2026-12-31T00:00:00.000Z',
  });

  const withdrawn = await win.proxyCall<{ ok: true }>(
    'maker:chat-server:manage',
    [{ groupId: f.d1.pendingRoomId, action: { type: 'withdrawJoinRequest' } }],
  );
  assert.deepEqual(withdrawn, { ok: true });

  const listed = await win.proxyCall<{ ok: true; joinRequests?: { requests: Array<{ id: string; displayName: string }> } }>(
    'maker:chat-server:manage',
    [{ groupId: f.groupId, action: { type: 'listJoinRequests', status: 'pending', limit: 20 } }],
  );
  assert.equal(listed.ok, true);
  assert.equal(listed.joinRequests?.requests.length, 1);
  assert.equal(listed.joinRequests?.requests[0]?.id, f.d1.joinRequestId);
  assert.equal(listed.joinRequests?.requests[0]?.displayName, 'Pending Applicant');

  const decided = await win.proxyCall<{ ok: true; decidedBy?: string | null; finalStatus?: string }>(
    'maker:chat-server:manage',
    [{ groupId: f.groupId, action: { type: 'decideJoinRequest', requestId: f.d1.joinRequestId, decision: 'approve' } }],
  );
  assert.equal(decided.ok, true);
  assert.equal(decided.finalStatus, 'approved');
  assert.equal('room' in decided, false);

  f.d1.selfRole = 'member';
  assert.equal((await win.call('maker:chat-server:manage', [{ groupId: f.groupId, action: { type: 'listJoinRequests', status: 'pending' } }])).status, 403);
  assert.equal((await win.call('maker:chat-server:manage', [{ groupId: f.groupId, action: { type: 'decideJoinRequest', requestId: f.d1.joinRequestId, decision: 'reject' } }])).status, 403);
});
