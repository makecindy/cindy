/** Server-backed group data and management for the headless Host. Agent turns are installed in G2. */
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { inArray } from 'drizzle-orm';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { createBotGroupRemoteResourceProvider, type BotGroupRemoteService } from '../../../desktop/src/main/maker-ipc/botGroupRemoteResourceCore.js';
import { chatGroupFailure } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import type { RemoteResourceProvider } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { BOT_GROUP_ASSISTANT_AVATAR, BOT_GROUP_ASSISTANT_NAME, chatGroupNotificationPreference,
  type BotGroupDetail, type BotGroupMemberView, type BotGroupMessageView, type BotGroupSummary,
  readBotGroupAssistantNotice, type ChatGroupAction, type ChatServerApi } from '@cindy/maker-shared/botGroupChat';
import { chatGroupInvitationActor, chatGroupManagementActor, chatGroupMemberName, chatGroupOwnCompanionRemoval, chatGroupOwnerName } from '@cindy/maker-shared/botGroupPresentation';
import type WebSocket from 'ws';
import { createHostGroupChanges } from './group-changes.js';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTITY_TTL_MS = 60_000;
const LIST_TTL_MS = 15_000;
const MAX_LIST_PAGES = 10;
const MAX_GROUPS = 200;
const MAX_MESSAGES = 100;
const SUMMARY_CONCURRENCY = 8;
function roomId(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error('INVALID_INPUT');
  return value;
}
interface Actor { id: string; kind: string; externalId?: string; name: string; avatar?: string | null; homeDeviceId?: string | null; disabled?: boolean }
interface Member { id: string; kind: 'human' | 'bot' | 'integration'; name: string; state: string; role: 'owner' | 'admin' | 'member' | 'guest';
  displayName?: string; nickname?: string | null; groupAvatar?: string | null; defaultAvatarUrl?: string | null; avatar?: string | null;
  ownerActorId: string; ownerName?: string; guestAccess?: 'none' | 'chat' | 'tools'; accessRevision?: number; assistant?: boolean;
  orgName?: string | null; department?: string | null; departmentPath?: string | null; external?: boolean; showOrgName?: boolean }
interface Room { id: string; kind: string; state?: string; name: string; topic?: string; description?: string; archived: boolean;
  dissolved_at?: string | null; created_at: string; updated_at: string; revision: number; head?: string;
  response_mode: 'all' | 'mentioned'; speaking_mode: 'auto' | 'sequential'; organizer_id?: string | null; assistant?: boolean;
  allow_mention_all_bots?: boolean; allow_member_mention_all?: boolean; allow_member_invites?: boolean;
  default_notification_scope?: 'all' | 'mentions'; org_name?: string | null; external?: boolean }
interface Message { id: string; seq: string; authorId: string; author: { kind: string; name: string }; content: Array<{ type: string; text?: string; fallback?: string; caption?: string; mediaId?: string; mimeType?: string; name?: string }>;
  origin?: string; createdAt: string; deleted: boolean; threadRootId?: string | null; mentions?: string[]; mentionAudience?: 'humans' | 'bots' | 'everyone'; replyCount?: number }
interface Snapshot { room: Room; members: Member[]; messages: Message[]; cursor: string; reads?: Array<{ thread_key: string; read_seq: string; muted?: boolean; notification_scope?: 'all' | 'mentions' | null }> }
interface Identity { self: string; actors: Actor[]; capabilities: Record<string, unknown>; assistantId: string | null }

export interface HostGroupEntryPorts {
  request<T>(route: string, signal: AbortSignal, method?: string, body?: unknown, actorId?: string): Promise<T>;
  captureAccess(peer: string, write: boolean): () => void;
  profileHoldGeneration(): number;
  profileHeld(): boolean;
  changed?(groupId: string): void;
  endpoint?(): string | null | undefined;
  token?(): string | null;
  openSocket?(url: URL): Promise<WebSocket>;
  subscribeAuth?(listener: () => void): () => void;
  now?(): number;
}

export function createHostGroupEntry(ports: HostGroupEntryPorts): RemoteResourceProvider & { dispose(): void } {
  const now = ports.now ?? Date.now;
  let disposed = false;
  const writeAuthority = new AsyncLocalStorage<() => void>();
  let identityRead: { owner: string; db: unknown; started: number; promise: Promise<Identity> } | null = null;
  let listRead: { owner: string; db: unknown; generation: number; started: number; promise: Promise<BotGroupDetail[]> } | null = null;
  let roomsRead: { owner: string; db: unknown; generation: number; started: number; promise: Promise<Room[]> } | null = null;
  const summaryReads = new Map<string, { owner: string; db: unknown; generation: number; started: number; promise: Promise<BotGroupDetail> }>();
  const emitChanged = (id: string) => {
    listRead = null;
    if (id) summaryReads.delete(id);
    else { roomsRead = null; summaryReads.clear(); }
    ports.changed?.(id);
  };
  const changes = ports.endpoint && ports.token && ports.openSocket ? createHostGroupChanges({
    endpoint: ports.endpoint, token: ports.token, openSocket: ports.openSocket,
    current: () => !disposed && !isAppSessionBoundaryPending(), changed: emitChanged,
    identityDenied: () => { identityRead = null; emitChanged(''); },
  }) : null;
  const invalidate = () => { identityRead = null; listRead = null; roomsRead = null; summaryReads.clear(); changes?.ownerChanged(); };
  const offInvalidated = onAppSessionInvalidated(invalidate);
  const offAuth = ports.subscribeAuth?.(invalidate);
  const captureScope = () => {
    const owner = activeOwnerScopeKey();
    const db = getCurrentDbClientSnapshot();
    const generation = ports.profileHoldGeneration();
    return () => !disposed && !isAppSessionBoundaryPending() && owner === activeOwnerScopeKey()
      && db === getCurrentDbClientSnapshot() && generation === ports.profileHoldGeneration();
  };
  const request = async <T>(route: string, method = 'GET', body?: unknown, actorId?: string): Promise<T> => {
    const current = captureScope();
    if (!current()) throw new Error('OWNER_CHANGED');
    const assertWrite = writeAuthority.getStore();
    if (method !== 'GET') {
      if (!assertWrite || ports.profileHeld()) throw new Error('PRECONDITION_FAILED');
      assertWrite();
    }
    const result = await ports.request<T>(route, new AbortController().signal, method, body, actorId);
    if (!current()) throw new Error('OWNER_CHANGED');
    assertWrite?.();
    return result;
  };
  const identity = async (): Promise<Identity> => {
    const owner = activeOwnerScopeKey(), db = getCurrentDbClientSnapshot();
    const cached = identityRead;
    if (cached && cached.owner === owner && cached.db === db && now() - cached.started < IDENTITY_TTL_MS) return cached.promise;
    const started = now();
    const promise = (async () => {
      const [me, actors] = await Promise.all([
        request<{ actor?: { id?: string }; groupAssistantActorId?: string; capabilities?: Record<string, unknown> }>('/me'),
        request<Actor[]>('/actors'),
      ]);
      const self = roomId(me.actor?.id);
      if (!Array.isArray(actors)) throw new Error('INVALID_CHAT_RESPONSE');
      changes?.watch(self);
      return { self, actors: actors.filter(row => row && typeof row.id === 'string' && ID.test(row.id) && row.disabled !== true),
        capabilities: me.capabilities ?? {}, assistantId: me.capabilities?.groupAssistant === 1 && typeof me.groupAssistantActorId === 'string'
          ? me.groupAssistantActorId : null };
    })().catch(error => { if (identityRead?.promise === promise) identityRead = null; throw error; });
    identityRead = { owner, db, started, promise };
    return promise;
  };
  const safe = async <T>(run: () => Promise<T>) => {
    try { return { ok: true as const, ...await run() }; }
    catch (error) { return chatGroupFailure(error); }
  };
  const snapshot = async (id: string): Promise<Snapshot> => {
    const value = await request<Snapshot>(`/conversations/${roomId(id)}/snapshot`);
    if (!value || value.room?.id !== id || value.room.kind !== 'group' || !Array.isArray(value.members)) throw new Error('CONVERSATION_NOT_FOUND');
    return value;
  };
  const listRooms = async (): Promise<Room[]> => {
    const rooms: Room[] = [];
    let after: string | undefined;
    let pages = 0;
    do {
      const page = await request<Room[]>(`/conversations?limit=100${after ? `&after=${after}` : ''}`);
      if (!Array.isArray(page)) throw new Error('INVALID_CHAT_RESPONSE');
      rooms.push(...page.filter(room => room.state === 'joined' && room.kind === 'group' && !room.archived).slice(0, MAX_GROUPS - rooms.length));
      const next = page.length === 100 ? roomId(page.at(-1)?.id) : undefined;
      if (next && next === after) throw new Error('INVALID_CHAT_RESPONSE');
      after = next;
      pages++;
    } while (after && rooms.length < MAX_GROUPS && pages < MAX_LIST_PAGES);
    return rooms;
  };
  const memberViews = (members: Member[], person: Identity): BotGroupMemberView[] => members.filter(member => member.state === 'joined').map(member => {
    const owned = member.ownerActorId === person.self;
    const actor = person.actors.find(actor => actor.id === member.id);
    const assistant = member.assistant === true || member.id === person.assistantId;
    const rawAvatar = assistant ? BOT_GROUP_ASSISTANT_AVATAR : member.groupAvatar ?? member.avatar ?? member.defaultAvatarUrl ?? '';
    const avatarUrl = rawAvatar.startsWith('https://') ? rawAvatar : null;
    const base = { botId: actor?.externalId || member.id, actorId: member.id, actorKind: member.kind, isSelf: member.id === person.self,
      isOwned: owned, role: member.role, ownerActorId: member.ownerActorId, ownerName: member.kind === 'bot' ? chatGroupOwnerName(member, members) : member.ownerName,
      displayName: member.displayName, nickname: member.nickname, groupAvatar: member.groupAvatar, defaultAvatarUrl: member.defaultAvatarUrl,
      orgName: member.orgName, department: member.department, departmentPath: member.departmentPath, external: member.external,
      showOrgName: member.showOrgName, guestAccess: member.guestAccess, accessRevision: member.accessRevision,
      name: assistant ? BOT_GROUP_ASSISTANT_NAME : chatGroupMemberName(member, members),
      avatar: avatarUrl ? '' : rawAvatar, avatarUrl, avatarColor: 'violet', status: 'active' as const,
      ...(assistant ? { assistant: true } : {}), ...(owned && member.kind === 'bot' ? { homeDeviceId: actor?.homeDeviceId ?? null } : {}) };
    return base;
  });
  const messageViews = (items: Message[], members: Member[], self: string, assistantId: string | null): BotGroupMessageView[] => items
    .filter(message => {
      if (message.deleted || message.threadRootId) return false;
      const author = members.find(member => member.id === message.authorId);
      if (!author?.assistant && message.authorId !== assistantId) return true;
      // The group Cindy's computer notice belongs to its requester, not to the whole room.
      // This Host has no assistant-device composer card before G2, so its own notice stays visible.
      const notice = readBotGroupAssistantNotice(message);
      return !notice || notice.requesterId === self;
    })
    .sort((a, b) => BigInt(a.seq) < BigInt(b.seq) ? -1 : 1)
    .map((message, index) => {
      const member = members.find(candidate => candidate.id === message.authorId);
      const text = message.content.map(block => block.type === 'text' ? block.text ?? block.fallback ?? '' : block.fallback ?? '')
        .filter(Boolean).join('\n');
      const attachments = message.content.filter(block => block.type === 'media' && typeof block.mediaId === 'string').map(block => ({
        id: block.mediaId!, name: block.name ?? block.caption ?? 'Attachment', category: 'file' as const,
        mimeType: block.mimeType ?? '', size: 0, url: null, path: null, state: 'unavailable' as const,
      }));
      return { id: message.id, sequence: index + 1, serverSequence: message.seq,
        kind: message.origin === 'system' ? 'notice' as const : 'message' as const,
        authorKind: message.origin === 'system' ? 'system' as const : message.author.kind === 'human' ? 'user' as const : 'bot' as const,
        authorBotId: message.author.kind === 'human' ? null : message.authorId,
        authorName: member ? chatGroupMemberName(member, members) : message.author.name,
        isSelf: message.authorId === self, content: text, mentions: { all: message.mentionAudience === 'humans' || message.mentionAudience === 'everyone',
          ...(message.mentionAudience === 'bots' || message.mentionAudience === 'everyone' ? { allBots: true } : {}), botIds: message.mentions ?? [] },
        noticeCode: null, planId: null, files: [], attachments, createdAt: Date.parse(message.createdAt),
        threadRootId: message.threadRootId ?? null, replyCount: message.replyCount };
    });
  const detail = async (id: string, summaryOnly = false): Promise<BotGroupDetail> => {
    const [person, roomSnapshot] = await Promise.all([identity(), snapshot(id)]);
    changes?.watchRoom(id, roomSnapshot.cursor);
    const room = roomSnapshot.room;
    const page = summaryOnly ? roomSnapshot.messages : await request<Message[]>(`/conversations/${id}/messages?limit=${MAX_MESSAGES}`);
    if (!Array.isArray(page)) throw new Error('INVALID_CHAT_RESPONSE');
    const messages = messageViews(page, roomSnapshot.members, person.self, person.assistantId);
    const visibleSnapshotMessages = messageViews(roomSnapshot.messages, roomSnapshot.members, person.self, person.assistantId);
    const last = visibleSnapshotMessages.at(-1);
    const members = memberViews(roomSnapshot.members, person);
    const mainRead = roomSnapshot.reads?.find(row => row.thread_key === 'main');
    const summary: BotGroupSummary = { id, name: room.name, serverBacked: true, conversationKind: 'group',
      archived: room.archived, dissolvedAt: room.dissolved_at ?? null, revision: room.revision,
      topic: room.topic, description: room.description, external: room.external, orgName: room.org_name,
      supportsGroupLeave: true, supportsDissolve: person.capabilities.groupLifecycleVersion === 1,
      supportsListRemoval: false,
      supportsNotificationSettings: person.capabilities.groupNotificationSettings === 1,
      ...(roomSnapshot.reads ? chatGroupNotificationPreference(room, mainRead) : {}),
      supportsMemberInvites: person.capabilities.groupMemberInvites === 1, allowMemberInvites: room.allow_member_invites === true,
      canInvite: !room.archived && !room.dissolved_at && !!chatGroupInvitationActor(roomSnapshot.members, person.self,
        person.capabilities.groupMemberInvites === 1 && room.allow_member_invites === true),
      supportsMemberMentionAll: person.capabilities.groupMemberMentionAll === 1, allowMemberMentionAll: room.allow_member_mention_all === true,
      supportsMentionAudiences: person.capabilities.groupMentionAudiences === 1, allowMentionAllBots: room.allow_mention_all_bots === true,
      // The server may have the public group assistant, but this Host does not run it until G2.
      supportsGroupAssistant: false, assistantEnabled: room.assistant !== false,
      independentReplies: person.capabilities.independentReplies === 1,
      selfActorId: person.self, members, replyMode: room.response_mode, speakingMode: room.speaking_mode,
      ...(mainRead ? { readSequence: mainRead.read_seq } : {}),
      organizerBotId: room.organizer_id ? person.actors.find(actor => actor.id === room.organizer_id)?.externalId ?? room.organizer_id : null,
      projectDir: null, lastMessage: last ? { messageId: last.id, threadRootId: last.threadRootId ?? null,
        isSelf: last.isSelf, authorKind: last.authorKind, authorName: last.authorName, noticeCode: last.noticeCode,
        preview: last.content.slice(0, 80), createdAt: last.createdAt } : null,
      speakingBotIds: [], planningBotId: null, openPlan: null,
      lastReplyAt: visibleSnapshotMessages.reduce((at, row) => !row.isSelf ? Math.max(at, row.createdAt) : at, 0),
      createdAt: Date.parse(room.created_at), updatedAt: Date.parse(room.updated_at) };
    return { ...summary, messages: summaryOnly ? [] : messages, hasMoreBefore: !summaryOnly && page.length === MAX_MESSAGES,
      round: { status: 'idle', speakers: [], canContinue: false, canStop: false }, plans: [] };
  };
  const cachedRooms = (): Promise<Room[]> => {
    const owner = activeOwnerScopeKey(), db = getCurrentDbClientSnapshot(), generation = ports.profileHoldGeneration();
    if (roomsRead?.owner === owner && roomsRead.db === db && roomsRead.generation === generation
      && now() - roomsRead.started < LIST_TTL_MS) return roomsRead.promise;
    const started = now();
    const promise = listRooms().catch(error => { if (roomsRead?.promise === promise) roomsRead = null; throw error; });
    roomsRead = { owner, db, generation, started, promise };
    return promise;
  };
  const summary = (id: string): Promise<BotGroupDetail> => {
    const owner = activeOwnerScopeKey(), db = getCurrentDbClientSnapshot(), generation = ports.profileHoldGeneration();
    const cached = summaryReads.get(id);
    if (cached?.owner === owner && cached.db === db && cached.generation === generation
      && now() - cached.started < LIST_TTL_MS) return cached.promise;
    const started = now();
    const promise = detail(id, true).catch(error => { if (summaryReads.get(id)?.promise === promise) summaryReads.delete(id); throw error; });
    summaryReads.set(id, { owner, db, generation, started, promise });
    return promise;
  };
  const listGroups = (): Promise<BotGroupDetail[]> => {
    const owner = activeOwnerScopeKey(), db = getCurrentDbClientSnapshot(), generation = ports.profileHoldGeneration();
    if (listRead?.owner === owner && listRead.db === db && listRead.generation === generation
      && now() - listRead.started < LIST_TTL_MS) return listRead.promise;
    const started = now();
    const promise = (async () => {
      const rooms = await cachedRooms();
      const visible = new Set(rooms.map(room => room.id));
      for (const id of summaryReads.keys()) if (!visible.has(id)) summaryReads.delete(id);
      const groups: BotGroupDetail[] = [];
      for (let start = 0; start < rooms.length; start += SUMMARY_CONCURRENCY) {
        const batch = await Promise.allSettled(rooms.slice(start, start + SUMMARY_CONCURRENCY).map(room => summary(room.id)));
        groups.push(...batch.flatMap(item => item.status === 'fulfilled' ? [item.value] : []));
      }
      return groups;
    })().catch(error => { if (listRead?.promise === promise) listRead = null; throw error; });
    listRead = { owner, db, generation, started, promise };
    return promise;
  };
  const manager = (s: Snapshot, self: string) => chatGroupManagementActor(s.members, self);
  const manage: ChatServerApi['manage'] = input => safe(async () => {
    const id = roomId(input.groupId);
    const person = await identity();
    const action = input.action as ChatGroupAction;
    const s = await snapshot(id);
    let route = `/conversations/${id}`;
    let method = 'POST';
    let body: Record<string, unknown> = { operationId: randomUUID() };
    let actorId: string | undefined;
    switch (action.type) {
      case 'read': {
        if (!s.reads) return {};
        const message = s.messages.find(row => row.id === action.messageId)
          ?? await request<Message>(`${route}/messages/${roomId(action.messageId)}`);
        if (message.threadRootId) throw new Error('MAIN_MESSAGE_REQUIRED');
        const previous = BigInt(s.reads.find(row => row.thread_key === 'main')?.read_seq ?? '0');
        if (BigInt(message.seq) <= previous) return {};
        route += '/read'; body = { operationId: `read-main:${id}:${message.seq}`, readSeq: message.seq };
        break;
      }
      case 'notifications': route += '/read'; body = { ...body, readSeq: '0', notificationMode: action.mode }; break;
      case 'update': case 'archive':
        if (action.type === 'update' && ((action.allowMemberInvites !== undefined && person.capabilities.groupMemberInvites !== 1)
          || (action.allowMemberMentionAll !== undefined && person.capabilities.groupMemberMentionAll !== 1)
          || (action.allowMentionAllBots !== undefined && person.capabilities.groupMentionAudiences !== 1))) throw new Error('CHAT_UNAVAILABLE');
        method = 'PATCH'; body = { ...body, ...action }; delete body.type;
        actorId = manager(s, person.self); break;
      case 'member':
        route += '/members'; body = { ...body, actorId: action.actorId, action: action.action, ...(action.role ? { role: action.role } : {}) };
        if (action.action === 'remove') {
          const own = chatGroupOwnCompanionRemoval(s.members, person.self, action.actorId, person.assistantId);
          if (own) { body.action = 'leave'; actorId = own.id; break; }
        }
        actorId = action.action === 'leave' ? undefined : action.action === 'invite'
          ? chatGroupInvitationActor(s.members, person.self, person.capabilities.groupMemberInvites === 1 && s.room.allow_member_invites === true)
          : manager(s, person.self);
        break;
      case 'dissolve':
        route += '/dissolve'; body = { ...body, expectedRevision: action.expectedRevision };
        actorId = s.members.find(member => member.state === 'joined' && member.role === 'owner' && member.ownerActorId === person.self)?.id;
        if (!actorId) throw new Error('OWNER_REQUIRED'); break;
      case 'hide':
        throw new Error('LIFECYCLE_UNAVAILABLE');
      default:
        throw new Error('CHAT_UNAVAILABLE');
    }
    await request(route, method, body, actorId);
    emitChanged(action.type === 'archive' || action.type === 'dissolve'
      || (action.type === 'member' && action.action === 'leave') ? '' : id);
    return {};
  });
  const chatServer: Pick<ChatServerApi, 'manage' | 'ownedBots'> = {
    manage,
    ownedBots: () => safe(async () => ({ bots: (await identity()).actors.filter(actor => actor.kind === 'bot' && actor.externalId)
      .map(actor => ({ actorId: actor.id, botId: actor.externalId, name: actor.name, avatar: actor.avatar, homeDeviceId: actor.homeDeviceId })) })),
  };
  const service: BotGroupRemoteService = {
    chatServer: chatServer as ChatServerApi,
    listGroups: () => safe(async () => ({ groups: await listGroups() })),
    getGroup: id => safe(async () => ({ group: await detail(roomId(id)) })),
    createGroup: input => safe(async () => {
      const value = input as { name?: unknown; botIds?: unknown };
      if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 40 || !Array.isArray(value.botIds)
        || value.botIds.length > 6) throw new Error('INVALID_INPUT');
      const person = await identity();
      const participants = value.botIds.map(botId => {
        const actor = person.actors.find(row => row.externalId === botId && row.kind === 'bot');
        if (!actor) throw new Error('MEMBER_UNAVAILABLE');
        return actor.id;
      });
      const created = await request<{ id: string }>('/conversations', 'POST', { operationId: randomUUID(), kind: 'group', name: value.name.trim(), participants });
      emitChanged(''); return { groupId: roomId(created.id) };
    }),
    updateGroup: input => safe(async () => {
      const value = input as Record<string, unknown>;
      const id = roomId(value.groupId);
      const s = await snapshot(id);
      const person = await identity();
      if ((value.allowMemberInvites !== undefined && person.capabilities.groupMemberInvites !== 1)
        || (value.allowMemberMentionAll !== undefined && person.capabilities.groupMemberMentionAll !== 1)
        || (value.allowMentionAllBots !== undefined && person.capabilities.groupMentionAudiences !== 1)) throw new Error('CHAT_UNAVAILABLE');
      const patch: Record<string, unknown> = { operationId: randomUUID(), expectedRevision: value.expectedRevision ?? s.room.revision };
      for (const key of ['name', 'replyMode', 'speakingMode', 'allowMentionAllBots', 'allowMemberMentionAll', 'allowMemberInvites'] as const)
        if (value[key] !== undefined) patch[key === 'replyMode' ? 'responseMode' : key] = value[key];
      if (value.organizerBotId !== undefined) patch.organizerId = value.organizerBotId === null ? null
        : person.actors.find(actor => actor.externalId === value.organizerBotId)?.id ?? value.organizerBotId;
      await request(`/conversations/${id}`, 'PATCH', patch, manager(s, person.self));
      emitChanged(id); return {};
    }),
    setMembers: input => safe(async () => {
      const value = input as { groupId: string; botIds: string[]; addOnly?: boolean };
      if (!Array.isArray(value.botIds) || value.botIds.length > 6 || value.botIds.some(id => typeof id !== 'string')) throw new Error('INVALID_INPUT');
      const id = roomId(value.groupId), s = await snapshot(id), person = await identity();
      const selected = value.botIds.map(botId => person.actors.find(actor => actor.externalId === botId)?.id ?? roomId(botId));
      const actor = manager(s, person.self);
      for (const member of s.members.filter(member => !value.addOnly && member.kind === 'bot' && !member.assistant && member.state === 'joined' && !selected.includes(member.id)))
        await request(`/conversations/${id}/members`, 'POST', { operationId: randomUUID(), actorId: member.id, action: 'remove' }, actor);
      for (const memberId of selected.filter(memberId => !s.members.some(member => member.id === memberId && member.state === 'joined')))
        await request(`/conversations/${id}/members`, 'POST', { operationId: randomUUID(), actorId: memberId, action: 'invite' }, actor);
      emitChanged(id); return {};
    }),
    deleteGroup: id => safe(async () => {
      const groupId = roomId(id), s = await snapshot(groupId), person = await identity();
      const owned = s.members.some(member => member.ownerActorId === person.self && member.role === 'owner');
      await request(`/conversations/${groupId}${owned ? '' : '/members'}`, owned ? 'PATCH' : 'POST',
        owned ? { operationId: randomUUID(), archived: true, expectedRevision: s.room.revision }
          : { operationId: randomUUID(), actorId: person.self, action: 'leave' }, owned ? manager(s, person.self) : undefined);
      emitChanged(''); return {};
    }),
  };
  const provider = createBotGroupRemoteResourceProvider(() => disposed ? null : service, {
    captureScope,
    captureWrite(context) { return ports.captureAccess(context.controllerDeviceId, true); },
    runWrite(context, run) {
      const assertAccess = ports.captureAccess(context.controllerDeviceId, true);
      const scopeCurrent = captureScope();
      const assertWrite = () => {
        assertAccess();
        if (!scopeCurrent() || ports.profileHeld()) throw new Error('PRECONDITION_FAILED');
      };
      assertWrite();
      return writeAuthority.run(assertWrite, run);
    },
    async remoteVisibility(botIds) {
      if (!botIds.length) return new Map();
      const rows = await getDbClient().drizzle.select({ id: botProfiles.id, hiddenAt: botProfiles.hiddenAt, status: botProfiles.status })
        .from(botProfiles).where(inArray(botProfiles.id, [...new Set(botIds)]));
      return new Map(rows.map(row => [row.id, isBotVisibleRemotely(row)]));
    },
    executionAvailable: false,
  });
  return { ...provider, dispose() { disposed = true; identityRead = null; listRead = null; roomsRead = null;
    summaryReads.clear(); offInvalidated(); offAuth?.(); changes?.dispose(); } };
}
