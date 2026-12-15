// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatGroupView, createChatServerClient, type ChatSnapshot } from '@/chat/chatServerClient';
import { createChatInviteShares } from '@/chat/chatInviteShare';
const h = vi.hoisted(() => ({ api: null as any, enabled: true, uuid: 0 }));
vi.mock('expo-crypto', () => ({ randomUUID: () => `operation-${++h.uuid}` }));
vi.mock('@/chat/useChatServer', () => ({ useChatClient: () => h.api }));
import { useBotGroupSettingsManagement, useCloudGroupCandidates } from '@/session/useBotGroupSettingsManagement';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let snapshot: ChatSnapshot;
let root: Root | undefined;
let result: ReturnType<typeof useBotGroupSettingsManagement>;
let candidates: ReturnType<typeof useCloudGroupCandidates>;
let source: ReturnType<typeof chatGroupView>;
const request = vi.fn();
const shareFetch = vi.fn();
const shareId = 'b'.repeat(32), shareBase = 'https://share.example.invalid';
const writes = () => request.mock.calls.filter(call => call[1] === 'POST' || call[1] === 'PATCH');
function Probe() { result = useBotGroupSettingsManagement(source, h.enabled); candidates = useCloudGroupCandidates(h.enabled); return null; }
async function render() { root ??= createRoot(document.createElement('div')); await act(async () => root!.render(createElement(Probe))); }
function api(owner = 'account-1') {
  const current = () => h.api.owner === owner;
  const shares = createChatInviteShares({ baseUrl: () => shareBase, region: 'global', realm: 'global', current, apiFetch: shareFetch });
  return { owner, enabled: true, current, client: createChatServerClient(request, undefined, undefined, shares) };
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  vi.clearAllMocks(); h.enabled = true; h.uuid = 0;
  shareFetch.mockResolvedValue({ schemaVersion: 1, kind: 'chat-invite', includeAttribution: true,
    shareId, url: `${shareBase}/chat-invite/${shareId}` });
  snapshot = { room: { id: id(1), name: 'Group', description: 'Original', kind: 'group', archived: false, revision: 4,
    response_mode: 'all', speaking_mode: 'auto', created_at: '2026-10-01', updated_at: '2026-10-01' }, cursor: '1', messages: [], members: [
    { id: id(2), kind: 'human', ownerActorId: id(2), ownerName: '', name: 'Me', avatar: null, state: 'joined', role: 'owner' },
    { id: id(3), kind: 'bot', ownerActorId: id(2), ownerName: '', name: 'Bot', avatar: null, state: 'joined', role: 'member' },
  ] };
  source = chatGroupView({ snapshot, messages: [], before: null }, id(2));
  request.mockImplementation(async (path, method, body) => {
    if (path === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities: { groupSingleSpeaker: 1 } };
    if (path === '/actors') return [{ id: id(4), kind: 'bot', externalId: 'offline-bot', name: 'Offline bot', avatar: null, homeDeviceId: null }];
    if (path.endsWith('/snapshot')) return structuredClone(snapshot);
    if (method === 'PATCH') {
      if (!['owner', 'admin'].includes(snapshot.members[0].role)) throw Object.assign(new Error('ROLE_REQUIRED'), { status: 403 });
      if (body.expectedRevision !== snapshot.room.revision) throw Object.assign(new Error('REVISION_CONFLICT'), { status: 409 });
      if (body.name !== undefined) snapshot.room.name = body.name;
      if (body.description !== undefined) snapshot.room.description = body.description;
      if (body.allowMemberInvites !== undefined) snapshot.room.allow_member_invites = body.allowMemberInvites;
      if (body.allowMemberMentionAll !== undefined) snapshot.room.allow_member_mention_all = body.allowMemberMentionAll;
      snapshot.room.revision++;
      return { revision: snapshot.room.revision };
    }
    if (method === 'POST') return { state: 'joined' };
    throw new Error(`Unexpected ${path}`);
  });
  h.api = api();
});
afterEach(() => { act(() => root?.unmount()); root = undefined; });

it('reads and saves cloud settings and offers offline companions without any host connection', async () => {
  source = chatGroupView({ snapshot, messages: [], before: null }, id(2), [{ id: id(3), kind: 'bot', externalId: 'bot', name: 'Bot', avatar: null, homeDeviceId: 'pc' }]);
  await render();
  expect(result.editable).toBe(true);
  expect(result.group).toMatchObject({ description: 'Original', singleSpeaker: true });
  expect(result.group?.members.find(member => member.actorId === id(3))?.homeDeviceId).toBe('pc');
  expect(candidates.rows.map(row => row.id)).toEqual([id(4)]);
  await act(async () => { await result.act('update', { name: 'Renamed', description: 'Shared background', replyMode: 'mentioned', organizerBotId: id(3), allowMemberInvites: true, allowMemberMentionAll: false }); });
  expect(writes()[0]).toEqual([`/conversations/${id(1)}`, 'PATCH', { operationId: 'operation-1', expectedRevision: 4, name: 'Renamed', description: 'Shared background', responseMode: 'mentioned', organizerId: id(3), allowMemberInvites: true, allowMemberMentionAll: false }, id(2)]);
  expect(result.group).toMatchObject({ name: 'Renamed', description: 'Shared background', revision: 5, allowMemberInvites: true, allowMemberMentionAll: false });
  await act(async () => { await result.act('add-member', { botId: id(4) }); await result.act('set-member-role', { actorId: id(3), role: 'admin' }); await result.act('remove-member', { actorId: id(3) }); });
  expect(writes().slice(1).map(call => call[2])).toEqual([
    { operationId: 'operation-2', actorId: id(4), action: 'invite' },
    { operationId: 'operation-3', actorId: id(3), action: 'role', role: 'admin' },
    { operationId: 'operation-4', actorId: id(3), action: 'leave' },
  ]);
});

it.each(['member', 'guest'] as const)('keeps %s read-only based on account membership', async role => {
  snapshot.members[0].role = role; await render();
  expect(result.reason).toBe('permission');
  await expect(result.act('update', { name: 'Denied' })).rejects.toThrow('PERMISSION_DENIED');
  expect(writes()).toHaveLength(0);
  await act(async () => { await result.act('nickname', { actorId: id(2), nickname: ' Nana ' }); await result.act('add-member', { actorId: id(4) }); });
  expect(writes().map(call => [call[0], call[2], call[3]])).toEqual([
    [`/conversations/${id(1)}/nickname`, { operationId: 'operation-1', actorId: id(2), nickname: 'Nana' }, undefined],
    [`/conversations/${id(1)}/members`, { operationId: 'operation-2', actorId: id(4), action: 'invite' }, undefined],
  ]);
});

it('sets the execution computer for a phone-joined member without assuming a device', async () => {
  snapshot.members[0].role = 'member';
  snapshot.assistantComputers = [{ id: 'studio', name: 'Mac Studio' }];
  snapshot.room.assistant_device_id = null;
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, method, body, actor) => {
    if (path.endsWith('/assistant-device') && method === 'POST') {
      expect(actor).toBeUndefined();
      snapshot.room.assistant_device_id = body.deviceId;
      return { deviceId: body.deviceId };
    }
    return original(path, method, body, actor);
  });
  await render();
  expect(result.group?.assistantDeviceId).toBeNull();
  await act(async () => { await result.act('assistantDevice', { deviceId: 'studio' }); });
  expect(result.group?.assistantDeviceId).toBe('studio');
  expect(writes()).toHaveLength(1);
});

it('lets an ordinary member save notifications without a manager or online computer, and refreshes personal changes', async () => {
  snapshot.members[0].role = 'member';
  snapshot.room.default_notification_scope = 'mentions';
  snapshot.reads = [{ thread_key: 'main', read_seq: '7', muted: false, notification_scope: null }];
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, method, body, actor) => {
    if (path === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities: { groupNotificationSettings: 1 } };
    if (path.endsWith('/read') && method === 'POST') {
      expect(actor).toBeUndefined();
      snapshot.reads![0].notification_scope = body.notificationMode;
      return { readSeq: '7', muted: false, notificationScope: body.notificationMode };
    }
    return original(path, method, body, actor);
  });
  await render();
  expect(result.editable).toBe(false);
  expect(result.group).toMatchObject({ notificationMode: 'mentions', notificationModeInherited: true });
  await act(async () => { await result.act('notifications', { mode: 'mentions' }); });
  expect(writes()).toEqual([[`/conversations/${id(1)}/read`, 'POST', { operationId: 'operation-1', readSeq: '0', notificationMode: 'mentions' }]]);
  expect(result.group).toMatchObject({ notificationMode: 'mentions', notificationModeInherited: false });
  snapshot.room.default_notification_scope = 'all';
  await act(async () => { await result.refresh(); });
  expect(result.group).toMatchObject({ notificationMode: 'mentions', notificationModeInherited: false });
  snapshot.reads[0].muted = true;
  source = { ...source, notificationMode: 'none' };
  await render();
  expect(result.group?.notificationMode).toBe('none');
});

it('withdraws an owned companion as that actor without granting removal of other companions', async () => {
  snapshot.members[0].role = 'member';
  snapshot.members.push({ ...snapshot.members[1], id: id(8), ownerActorId: id(9) });
  await render();
  await act(async () => { await result.act('remove-member', { actorId: id(3) }); });
  expect(writes()).toEqual([[`/conversations/${id(1)}/members`, 'POST',
    { operationId: 'operation-1', actorId: id(3), action: 'leave' }, id(3)]]);
  await act(async () => { await expect(result.act('remove-member', { actorId: id(8) })).rejects.toThrow('PERMISSION_DENIED'); });
  expect(writes()).toHaveLength(1);
  snapshot.members[1].ownerActorId = id(9);
  await act(async () => { await result.refresh(); });
  await act(async () => { await expect(result.act('remove-member', { actorId: id(3) })).rejects.toThrow('PERMISSION_DENIED'); });
  expect(writes()).toHaveLength(1);
});

it('changes the group picture as a manager only on servers with groupAvatar', async () => {
  const picture = 'https://cdn.example.invalid/group.png';
  let capabilities: Record<string, number> = { groupSingleSpeaker: 1 };
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, method, body, actor) => {
    if (path === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities };
    const saved = await original(path, method, body, actor);
    if (method === 'PATCH' && body.avatar !== undefined) snapshot.room.avatar = body.avatar;
    return saved;
  });
  await render();
  await act(async () => { await expect(result.act('group-avatar', { avatar: picture })).rejects.toThrow('CHAT_UNAVAILABLE'); });
  expect(writes()).toHaveLength(0);
  capabilities = { groupSingleSpeaker: 1, groupAvatar: 1 };
  await act(async () => { await result.refresh(); });
  await act(async () => { await result.act('group-avatar', { avatar: picture }); });
  expect(writes()).toEqual([[`/conversations/${id(1)}`, 'PATCH', { operationId: 'operation-1', expectedRevision: 4, avatar: picture }, id(2)]]);
  expect(result.group).toMatchObject({ supportsGroupAvatar: true, avatarUrl: picture, revision: 5 });
  await act(async () => { await result.act('group-avatar', { avatar: null }); });
  expect(writes()[1]).toEqual([`/conversations/${id(1)}`, 'PATCH', { operationId: 'operation-2', expectedRevision: 5, avatar: null }, id(2)]);
  expect(result.group).not.toHaveProperty('avatarUrl');
  snapshot.members[0].role = 'member';
  await act(async () => { await result.refresh(); });
  await act(async () => { await expect(result.act('group-avatar', { avatar: picture })).rejects.toThrow('PERMISSION_DENIED'); });
  expect(writes()).toHaveLength(2);
});

it('switches the group Cindy as a manager only on servers with groupAssistant', async () => {
  snapshot.room.assistant = false;
  let me: Record<string, unknown> = {};
  let offline = false, snapshotDown = false;
  let meGate: Promise<void> | undefined;
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, method, body, actor) => {
    if (offline || (snapshotDown && path.endsWith('/snapshot'))) throw new Error('NETWORK_ERROR');
    if (path === '/me') { const answer = { actor: { id: id(2), kind: 'human' }, ...me }; await meGate; return answer; }
    const saved = await original(path, method, body, actor);
    if (method === 'PATCH' && body.assistant !== undefined) snapshot.room.assistant = body.assistant;
    return saved;
  });
  for (const older of [{}, { capabilities: { groupAssistant: 1 } }, { capabilities: { groupAssistant: 1 }, groupAssistantActorId: 'cindy' },
    { capabilities: { groupAssistant: 1 }, groupAssistantActorId: '00000000-0000-4000-0000-000000000001' }]) {
    me = older;
    await render(); await act(async () => { await result.refresh(); });
    expect(result.group).not.toHaveProperty('assistantEnabled');
    await act(async () => { await expect(result.act('set-assistant', { assistant: true })).rejects.toThrow('CHAT_UNAVAILABLE'); });
  }
  expect(writes()).toHaveLength(0);
  me = { capabilities: { groupAssistant: 1 }, groupAssistantActorId: id(20) };
  await act(async () => { await result.refresh(); });
  expect(result.group).toMatchObject({ supportsGroupAssistant: true, assistantEnabled: false });
  await act(async () => { await result.act('set-assistant', { assistant: true }); });
  expect(writes()).toEqual([[`/conversations/${id(1)}`, 'PATCH', { operationId: 'operation-1', expectedRevision: 4, assistant: true }, id(2)]]);
  expect(result.group).toMatchObject({ assistantEnabled: true, revision: 5 });
  snapshot.members[0].role = 'member';
  await act(async () => { await result.refresh(); });
  await act(async () => { await expect(result.act('set-assistant', { assistant: false })).rejects.toThrow('PERMISSION_DENIED'); });
  expect(writes()).toHaveLength(1);
  source = { ...source, supportsGroupAssistant: true, assistantEnabled: false };
  h.enabled = false; await render();
  offline = true; h.enabled = true; await render();
  await act(async () => { await Promise.resolve(); });
  expect(result).toMatchObject({ group: undefined, editable: false, reason: 'unavailable', shown: { revision: 4, assistantEnabled: true } });
  let answer!: () => void;
  h.enabled = false; await render();
  offline = false; snapshotDown = true; me = {}; meGate = new Promise<void>(resolve => { answer = resolve; });
  h.enabled = true; await render();
  await act(async () => { await Promise.resolve(); });
  expect(result).toMatchObject({ group: undefined, reason: 'unavailable', shown: { supportsGroupAssistant: true, assistantEnabled: true } });
  await act(async () => { answer(); await meGate; });
  expect(result.shown).toMatchObject({ supportsGroupAssistant: false });
});

it('shows a newer group Cindy value read elsewhere on the open settings and reads again before writing', async () => {
  snapshot.room.assistant = false;
  let hold: Promise<void> | undefined;
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (path, method, body, actor) => {
    if (path === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities: { groupAssistant: 1 }, groupAssistantActorId: id(20) };
    if (path.endsWith('/snapshot')) await hold;
    return original(path, method, body, actor);
  });
  await render(); await act(async () => { await result.refresh(); });
  expect(result).toMatchObject({ editable: true, group: { revision: 4, assistantEnabled: false } });
  snapshot.room = { ...snapshot.room, revision: 5, assistant: true };
  let release!: () => void;
  hold = new Promise<void>(resolve => { release = resolve; });
  await act(async () => { h.api.client.groupAssistant(snapshot.room, id(2)); await Promise.resolve(); });
  expect(result).toMatchObject({ editable: false, group: { assistantEnabled: true } });
  await act(async () => { release(); await hold; });
  await vi.waitFor(() => expect(result).toMatchObject({ editable: true, group: { revision: 5, assistantEnabled: true } }));
});

it('selects only an owned manager, never a foreign owner', async () => {
  snapshot.members[0].role = 'member'; snapshot.members[1].role = 'admin';
  snapshot.members.push({ ...snapshot.members[0], id: id(9), ownerActorId: id(9), role: 'owner' });
  await render(); await act(async () => { await result.act('remove-member', { actorId: id(4) }); });
  expect(writes()[0][3]).toBe(id(3));
});

it('reloads revoked roles after a rejected write without reporting it saved', async () => {
  await render(); snapshot.members[0].role = 'member';
  await act(async () => { await expect(result.act('update', { name: 'Denied' })).rejects.toThrow('ROLE_REQUIRED'); });
  expect(result.editable).toBe(false); expect(result.reason).toBe('permission');
  expect(result.group?.name).toBe('Group');
});

it('preserves the edit revision and returns conflicts instead of overwriting a newer value', async () => {
  await render(); snapshot.room.revision = 5; snapshot.room.name = 'Other edit';
  await act(async () => { await expect(result.act('update', { name: 'My draft', expectedRevision: 4 })).rejects.toThrow('REVISION_CONFLICT'); });
  expect(result.group).toMatchObject({ revision: 5, name: 'Other edit' });
  await act(async () => { await result.act('update', { name: 'Reviewed draft', expectedRevision: 5 }); });
  expect(writes()[1][2].operationId).not.toBe(writes()[0][2].operationId);
});

it('reuses the operation receipt on an explicit retry after an uncertain network result', async () => {
  await render(); const original = request.getMockImplementation()!; let fail = true;
  request.mockImplementation(async (...args) => { if (args[1] === 'POST' && fail) { fail = false; throw new Error('Network lost'); } return original(...args); });
  await act(async () => { await expect(result.act('add-member', { botId: id(4) })).rejects.toThrow('Network lost'); });
  await act(async () => { await result.act('add-member', { botId: id(4) }); });
  expect(writes()).toHaveLength(2); expect(writes()[0]).toEqual(writes()[1]);
});

it('replays the original write after a lost acknowledgement advances the readback revision', async () => {
  await render(); const original = request.getMockImplementation()!;
  let receipt: unknown;
  request.mockImplementation(async (...args) => {
    if (args[1] !== 'PATCH') return original(...args);
    if (receipt) return receipt;
    receipt = await original(...args);
    throw new Error('Acknowledgement lost');
  });
  await act(async () => { await expect(result.act('update', { description: 'Saved once', expectedRevision: 4 })).rejects.toThrow('Acknowledgement lost'); });
  expect(result.group?.revision).toBe(5);
  await act(async () => { await result.act('update', { description: 'Saved once', expectedRevision: 5 }); });
  expect(writes()).toHaveLength(2); expect(writes()[0]).toEqual(writes()[1]);
  expect(result.group?.revision).toBe(5);
});

it('keeps a confirmed save successful but blocks edits until failed readback recovers', async () => {
  await render(); const original = request.getMockImplementation()!;
  request.mockImplementation(async (...args) => { if (args[0].endsWith('/snapshot')) throw new Error('Unavailable'); return original(...args); });
  await act(async () => { await expect(result.act('update', { name: 'Saved' })).resolves.toEqual({ effects: [] }); });
  expect(result.editable).toBe(false); expect(result.reason).toBe('unavailable');
  request.mockImplementation(original); await act(async () => { await result.refresh(); });
  expect(result.group?.name).toBe('Saved'); expect(result.editable).toBe(true);
});

it('ignores pre-write snapshots and blocks duplicate edits while the write is pending', async () => {
  await render(); const original = request.getMockImplementation()!; let finishRead!: (value: unknown) => void; let first = true;
  request.mockImplementation(async (...args) => { if (args[0].endsWith('/snapshot') && first) { first = false; return new Promise(resolve => { finishRead = resolve; }); } return original(...args); });
  let oldRead!: Promise<void>; await act(async () => { oldRead = result.refresh(); });
  await expect(result.act('update', { name: 'Unverified' })).rejects.toThrow('PERMISSION_DENIED');
  await act(async () => { finishRead(structuredClone(snapshot)); await oldRead; });
  let finishWrite!: () => void;
  request.mockImplementation(async (...args) => { if (args[1] === 'PATCH') await new Promise<void>(resolve => { finishWrite = resolve; }); return original(...args); });
  let write!: Promise<unknown>; await act(async () => { write = result.act('update', { name: 'One write' }); });
  await expect(result.act('update', { name: 'Duplicate' })).rejects.toThrow('PERMISSION_DENIED');
  await act(async () => { finishWrite(); await write; });
  expect(writes()).toHaveLength(1);
});

it('discards account and closed-sheet read results and never revives their authorization', async () => {
  let finish!: (value: unknown) => void; const original = request.getMockImplementation()!;
  request.mockImplementation(async (...args) => args[0].endsWith('/snapshot') ? new Promise(resolve => { finish = resolve; }) : original(...args));
  await render(); const oldAct = result.act;
  h.enabled = false; h.api = api('account-2'); await render();
  await act(async () => { finish(structuredClone(snapshot)); });
  expect(result.group).toBeUndefined(); expect(result.editable).toBe(false);
  await expect(oldAct('update', { name: 'Late' })).rejects.toThrow('PERMISSION_DENIED');
  expect(writes()).toHaveLength(0);
});

it('creates an invite link as the manager and rejects a malformed token', async () => {
  await render();
  const token = 'A'.repeat(43);
  request.mockImplementationOnce(async () => ({ token, expiresAt: null, reusable: true }));
  let link: Awaited<ReturnType<typeof result.invite>> = null;
  await act(async () => { link = await result.invite(); });
  expect(link).toEqual({ link: `${shareBase}/chat-invite/${shareId}`, expiresAt: null, reusable: true });
  expect(shareFetch).toHaveBeenCalledExactlyOnceWith('/api/shares', expect.objectContaining({
    body: expect.objectContaining({ reference: id(1), token, actorId: id(2), authRealm: 'global' }),
  }));
  expect(writes().at(-1)?.slice(0, 2)).toEqual([`/conversations/${id(1)}/invite-links`, 'POST']);
  expect(writes().at(-1)?.[3]).toBe(id(2));
  request.mockImplementationOnce(async () => ({ token: 'short', expiresAt: null, reusable: true }));
  await act(async () => { await expect(result.invite()).rejects.toThrow('CHAT_RESPONSE_INVALID'); });
  expect(shareFetch).toHaveBeenCalledTimes(1);
});

it('reuses an invitation receipt after a lost share response and clears it after success', async () => {
  await render();
  const invite = { token: 'A'.repeat(43), expiresAt: null, reusable: true };
  request.mockResolvedValueOnce(invite);
  shareFetch.mockRejectedValueOnce(new Error('share-response-lost'));
  await act(async () => { await expect(result.invite()).rejects.toThrow('share-response-lost'); });
  const first = writes().at(-1)!;
  request.mockResolvedValueOnce(invite);
  await act(async () => { await expect(result.invite()).resolves.toMatchObject({ link: `${shareBase}/chat-invite/${shareId}` }); });
  expect(writes().at(-1)).toEqual(first);
  expect(shareFetch.mock.calls.map(([, options]) => options.body.token)).toEqual([invite.token, invite.token]);
  request.mockResolvedValueOnce({ ...invite, token: 'B'.repeat(43) });
  await act(async () => { await result.invite(); });
  expect(writes().at(-1)?.[2].operationId).not.toBe(first[2].operationId);
});

it.each([false, true])('creates a friend link as a member only when enabled (%s)', async enabled => {
  snapshot.members.forEach(member => { member.role = 'member'; });
  snapshot.room.allow_member_invites = enabled;
  await render();
  expect(result.editable).toBe(false);
  expect(result.group?.canInvite).toBe(enabled);
  if (!enabled) {
    await act(async () => { await expect(result.invite()).rejects.toThrow('PERMISSION_DENIED'); });
    expect(writes()).toHaveLength(0);
    return;
  }
  request.mockResolvedValueOnce({ token: 'A'.repeat(43), expiresAt: null, reusable: true });
  await act(async () => { await expect(result.invite()).resolves.toMatchObject({ link: `${shareBase}/chat-invite/${shareId}` }); });
  expect(writes().at(-1)).toEqual([`/conversations/${id(1)}/invite-links`, 'POST', expect.any(Object), id(2)]);
});

it.each(['account', 'group', 'manager'] as const)('does not reuse an uncertain invitation across a changed %s', async scope => {
  await render();
  const invite = { token: 'A'.repeat(43), expiresAt: null, reusable: true };
  shareFetch.mockRejectedValue(new Error('share-offline'));
  request.mockResolvedValueOnce(invite);
  await act(async () => { await expect(result.invite()).rejects.toThrow('share-offline'); });
  const first = writes().at(-1)!;
  if (scope === 'account') h.api = api('account-2');
  if (scope === 'group') snapshot.room.id = id(5);
  if (scope === 'manager') { snapshot.members[0].role = 'member'; snapshot.members[1].role = 'admin'; }
  source = chatGroupView({ snapshot, messages: [], before: null }, id(2));
  await render();
  request.mockResolvedValueOnce(invite);
  await act(async () => { await expect(result.invite()).rejects.toThrow('share-offline'); });
  expect(writes().at(-1)?.[2].operationId).not.toBe(first[2].operationId);
  expect(writes().at(-1)?.[0]).toBe(`/conversations/${scope === 'group' ? id(5) : id(1)}/invite-links`);
  expect(writes().at(-1)?.[3]).toBe(scope === 'manager' ? id(3) : id(2));
});

it('forwards chatMode and topicPostPermission updates when server advertises groupTopicMode', async () => {
  request.mockImplementation(async (route: string, method = 'GET') => {
    if (route === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities: { groupTopicMode: 1 } };
    if (route.endsWith('/snapshot')) return snapshot;
    if (method === 'PATCH') return {};
    return {};
  });
  await render();
  expect(result.group?.supportsTopicMode).toBe(true);
  await act(async () => {
    await result.act('update', { chatMode: 'topic', topicPostPermission: 'managers', replyMode: 'mentioned' });
  });
  expect(writes().at(-1)).toEqual([
    `/conversations/${id(1)}`,
    'PATCH',
    expect.objectContaining({ chatMode: 'topic', topicPostPermission: 'managers', responseMode: 'mentioned' }),
    id(2),
  ]);
});

it('restores the group bot reply position independently of topic mode', async () => {
  request.mockImplementation(async (route: string) => {
    if (route === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities: { groupBotReplyInThread: 1 } };
    if (route.endsWith('/snapshot')) return { ...snapshot, room: { ...snapshot.room, bot_reply_in_thread: true } };
    return {};
  });
  await render();
  expect(result.group).toMatchObject({ supportsBotReplyInThread: true, botReplyInThread: true });
  await act(async () => { await result.act('update', { botReplyInThread: false }); });
  expect(writes().at(-1)?.[2]).toMatchObject({ botReplyInThread: false });
  expect(writes().at(-1)?.[2]).not.toHaveProperty('chatMode');
});

it('forwards slowmodeSeconds and topicPostSlowmodeSeconds updates when server advertises groupSlowmode', async () => {
  request.mockImplementation(async (route: string, method = 'GET') => {
    if (route === '/me') return { actor: { id: id(2), kind: 'human' }, capabilities: { groupTopicMode: 1, groupSlowmode: 1 } };
    if (route.endsWith('/snapshot')) return snapshot;
    if (method === 'PATCH') return {};
    return {};
  });
  await render();
  expect(result.group?.supportsSlowmode).toBe(true);
  await act(async () => {
    await result.act('update', { slowmodeSeconds: 60, topicPostSlowmodeSeconds: 300 });
  });
  expect(writes().at(-1)).toEqual([
    `/conversations/${id(1)}`,
    'PATCH',
    expect.objectContaining({ slowmodeSeconds: 60, topicPostSlowmodeSeconds: 300 }),
    id(2),
  ]);
});
