import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS,
  BOT_GROUP_PERSONAL_REPLIES_ENABLED,
  botGroupStopRunEpoch,
  normalizeBotGroupJoinNote,
  resolveBotGroupMemberInvitePermission,
  type BotGroupAttachment,
  type ChatJoinRequestPage,
  type ChatMaskMention,
  type ChatMaskSettings,
  type ChatMaskState,
  type ChatServerResult,
} from '@cindy/maker-shared/botGroupChat';
import { chatGroupInvitationActor } from '@cindy/maker-shared/botGroupPresentation';
import type { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { AVATAR_MAX_BYTES, AVATAR_UPLOAD_MAX_EDGE_PX, readAvatarDimensions } from '../../../../desktop/src/main/profileEdit.js';
import { uploadPublicAsset } from '../../../../desktop/src/main/ossPublicUpload.js';
import { getSharp } from '../../../../desktop/src/main/utils/lazySharp.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { RequestNotSentError } from '../../../../desktop/src/main/serverApiClient.js';
import {
  ChatOperationReceipts,
  createChatRoomOperations,
  type ChatRoomPorts,
  type RoomAuthority,
} from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import type { createChatInviteShares } from '../../../../desktop/src/main/maker-ipc/chatInviteSharesCore.js';
import {
  ChatResponseError,
  isSlowmodeLimitedError,
  missingGroupCode,
  rateLimitDeadline,
  readSlowmodeRetryInfo,
} from '../../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { createInvitePreview, inviteFields, inviteResponse, validInvite } from '../../../../desktop/src/main/maker-ipc/chatServerReadsCore.js';
import {
  bodyText,
  chatGroupCapabilities,
  chatGroupPublicAddress,
  chatId,
  chatOperationId,
  createChatGroupManagement,
  groupActionInput,
  groupAssistantId,
  isGroupRoom,
  readChatSnapshot,
  type Actor,
  type ChatRequest,
  type Message,
  type Snapshot,
  type readChatMe,
} from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import type { RoomExecution } from '../../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import type { HostGroupEntryPorts } from '../group-entry.js';

export const CLOUD_CHAT_SERVER_CHANNELS = [
  'maker:chat-server:acceptInvite',
  'maker:chat-server:createInvite',
  'maker:chat-server:manage',
  'maker:chat-server:mask',
  'maker:chat-server:mentions',
  'maker:chat-server:ownedBots',
  'maker:chat-server:react',
  'maker:chat-server:revokeInvite',
  'maker:chat-server:status',
] as const;

export const CLOUD_CHAT_ROOM_CHANNELS = [
  ...CLOUD_CHAT_SERVER_CHANNELS,
  'maker:companion-avatar:resolve',
] as const;

export type CloudChatServerChannel = typeof CLOUD_CHAT_SERVER_CHANNELS[number];
export type CloudChatRoomChannel = typeof CLOUD_CHAT_ROOM_CHANNELS[number];

type Check = () => void;
type Me = Awaited<ReturnType<typeof readChatMe>>;
type LocalProfile = {
  id: string;
  status: string;
  avatar?: string | null;
  avatarColor?: string | null;
  displayName?: string;
  description?: string;
};

export interface CloudChatIdentity {
  readonly self: string;
  readonly selfDeviceId: string | null;
  readonly assistant: string | null;
  readonly actors: readonly Actor[];
  readonly me: Me;
  readonly capabilities: ReturnType<typeof chatGroupCapabilities>;
  readonly supportsMaskHistory: boolean;
  readonly personalMask: boolean;
  readonly supportsPersonalMentionHistory: boolean;
  readonly boundAssistantDevice: boolean;
}

export interface CloudChatCallContext {
  readonly authority: RoomAuthority & { assertDeliveryCurrent(room?: string): void };
  readonly revision: string;
  readonly signal: AbortSignal;
  readonly document: string;
  readonly identity: CloudChatIdentity;
  readonly snapshot?: Snapshot;
  canFinalize(): boolean;
  onDispatch(route: string, method: string, body: unknown): () => void;
}

export interface CloudChatRoomsPorts {
  request: HostGroupEntryPorts['request'];
  shares: Pick<
    ReturnType<typeof createChatInviteShares>,
    'createChatInviteShare' | 'resolveChatInviteShare' | 'notifyChatInviteRevoked' | 'chatInviteShareBase'
  >;
  ossBaseUrl(): string | null | undefined;
  token(): string | null;
  outboundFetch(url: string, init: RequestInit, beforeDispatch?: () => void): Promise<Response>;
  listCompanionDevices?(): Promise<readonly { deviceId: string; online: boolean }[]>;
  decodeAvatar?(input: { buffer: Uint8Array; mimeType: string }): Promise<{ width: number; height: number } | null>;
  readLocalProfiles(botIds: string[]): Promise<readonly LocalProfile[]>;
  companionCanClaim?(botId: string): boolean;
  personalList(): ReturnType<typeof createConversationListState>;
  retryAttachment?(groupId: string, mediaId: string, name: string, check: Check): Promise<BotGroupAttachment | null>;
  onChanged?(groupId: string): void;
  onReadStateChanged?(
    groupId: string,
    body: Record<string, unknown>,
    reply: unknown,
    shouldPublish?: () => boolean,
    options?: { emitOnlyIfChanged?: boolean; reader: CloudChatIdentity },
  ): void | Promise<void>;
  onAttachmentsChanged?(groupId: string, attachments: Record<string, BotGroupAttachment>): void;
  onCleanupDetachedRoom?(groupId: string, reason: 'left' | 'dissolved'): Promise<void>;
  onCancelMessageEdits?(groupId: string, messageId: string | null | undefined): void;
  onCheckRoomLeases?(groupId: string, scope?: 'own'): void;
  onSubscribeRoom?(groupId: string): void;
  log?(message: string, details?: unknown): void;
}

const RATE_LIMIT_FALLBACK_MS = 15_000;
const AVATAR_SIGNATURES: Record<string, readonly number[]> = {
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'image/jpeg': [0xff, 0xd8, 0xff],
};
const unsupported = () => Promise.reject(new Error('UNSUPPORTED_OPERATION'));

const maskTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const maskSettingsSchema: z.ZodType<ChatMaskSettings> = z.object({
  access: z.enum(['chat', 'tools']).optional(),
  companionId: chatId.nullable(),
  enabled: z.boolean(),
  trigger: z.enum(['scheduled', 'manual', 'always']),
  start: maskTime,
  end: maskTime,
  timeZone: z.string().min(1).max(100),
  resumeMinutes: z.number().int().min(1).max(1440),
  collectTodos: z.boolean(),
  digest: z.enum(['daily', 'manual']),
}).strict();
const maskInputSchema = z.object({
  groupId: chatId,
  action: z.union([
    z.object({ type: z.literal('save'), expectedRevision: z.number().int().nonnegative(), settings: maskSettingsSchema }).strict(),
    z.object({ type: z.enum(['participate', 'resume', 'stop', 'digest']) }).strict(),
  ]).optional(),
  operationId: chatOperationId.optional(),
}).strict();
const mentionsInputSchema = z.object({
  groupId: chatId,
  history: z.boolean().optional(),
  before: z.string().regex(/^[0-9]{1,19}$/).optional(),
  readIds: z.array(chatId).min(1).max(100).optional(),
  operationId: chatOperationId.optional(),
  originalId: chatId.optional(),
}).strict();
const reactInputSchema = z.object({
  groupId: chatId, messageId: chatId, emoji: z.string().min(1).max(128), present: z.boolean(),
}).strict();
const createInviteInputSchema = z.object({ groupId: chatId, clientId: chatOperationId }).strict();
const revokeInviteInputSchema = z.object({ groupId: chatId, link: z.string(), clientId: z.string().uuid() }).strict();
const acceptInviteInputSchema = z.object({
  link: z.string().min(1).max(2048),
  clientId: chatOperationId,
  mode: z.enum(['accept', 'request']).optional(),
  note: z.string().max(BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS).optional(),
}).strict();
const manageInputSchema = z.object({ groupId: chatId, action: groupActionInput });

async function defaultDecodeAvatar({ buffer }: { buffer: Uint8Array }): Promise<{ width: number; height: number } | null> {
  try {
    const { info } = await getSharp()(buffer, {
      limitInputPixels: AVATAR_UPLOAD_MAX_EDGE_PX ** 2,
      failOn: 'warning',
    }).raw().toBuffer({ resolveWithObject: true });
    return { width: info.width, height: info.height };
  } catch {
    return null;
  }
}

function decodeWireAvatarAction(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const record = raw as { action?: unknown };
  const action = record.action && typeof record.action === 'object' && !Array.isArray(record.action)
    ? record.action as { type?: unknown; avatar?: unknown } : null;
  if (!action || (action.type !== 'avatar' && action.type !== 'groupAvatar')) return raw;
  const set = action.avatar && typeof action.avatar === 'object' && !Array.isArray(action.avatar)
    ? action.avatar as { type?: unknown; data?: unknown } : null;
  if (!set || set.type !== 'set' || typeof set.data !== 'string') return raw;
  const data = Buffer.from(set.data, 'base64');
  if (data.byteLength > AVATAR_MAX_BYTES || data.toString('base64') !== set.data) {
    throwIpcError('INVALID_PARAMS', 'Invalid group avatar byte encoding');
  }
  return { ...record, action: { ...action, avatar: { ...set, data } } };
}

function formatChatResultError(error: unknown): ChatServerResult<never> {
  if (isIpcError(error)) throw error;
  if (isSlowmodeLimitedError(error)) {
    return { ok: false, errorCode: 'SLOWMODE_LIMITED', ...readSlowmodeRetryInfo(error) };
  }
  const retryAt = rateLimitDeadline(error, RATE_LIMIT_FALLBACK_MS);
  if (retryAt !== undefined) return { ok: false, errorCode: 'RATE_LIMITED', retryAt };
  return {
    ok: false,
    errorCode: error instanceof z.ZodError ? 'INVALID_INPUT'
      : error instanceof Error ? missingGroupCode(error.message) : 'REQUEST_FAILED',
  };
}

export function buildCloudChatIdentity(me: Me, actors: readonly Actor[]): CloudChatIdentity {
  const self = chatId.parse(me.actor.id);
  const caps = chatGroupCapabilities(me);
  const supportsMaskHistory = me.capabilities?.personalMask === 1;
  return {
    self,
    selfDeviceId: me.deviceId ?? null,
    assistant: groupAssistantId(me),
    actors: actors.filter(actor => actor && chatId.safeParse(actor.id).success),
    me,
    capabilities: caps,
    supportsMaskHistory,
    personalMask: BOT_GROUP_PERSONAL_REPLIES_ENABLED && supportsMaskHistory,
    supportsPersonalMentionHistory: caps.supportsPersonalMentionHistory,
    boundAssistantDevice: me.capabilities?.groupAssistantDevice === 1,
  };
}

export function createGroupAvatarUploader(
  ports: Pick<CloudChatRoomsPorts, 'ossBaseUrl' | 'token' | 'outboundFetch' | 'decodeAvatar'>,
) {
  const decodeAvatar = ports.decodeAvatar ?? defaultDecodeAvatar;

  return async function uploadAvatar(
    image: { type: 'set'; data: Uint8Array; mimeType: string },
    check: Check,
    signal: AbortSignal,
    checkDelivery: Check = check,
  ): Promise<string> {
    const sig = AVATAR_SIGNATURES[image.mimeType];
    const declared = sig && image.data.byteLength > 0 && image.data.byteLength <= AVATAR_MAX_BYTES
      && image.data.byteLength >= sig.length && sig.every((byte, index) => image.data[index] === byte)
      ? readAvatarDimensions(image.data, image.mimeType) : null;
    if (!declared || declared.width < 1 || declared.height < 1
      || declared.width > AVATAR_UPLOAD_MAX_EDGE_PX || declared.height > AVATAR_UPLOAD_MAX_EDGE_PX) {
      throw new Error('INVALID_PARAMS');
    }
    const decoded = await decodeAvatar({ buffer: image.data, mimeType: image.mimeType });
    if (!decoded || decoded.width !== declared.width || decoded.height !== declared.height) {
      throw new Error('INVALID_PARAMS');
    }
    check();
    const baseUrl = ports.ossBaseUrl();
    if (!baseUrl) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
    let denied: unknown;
    let putDispatched = false;
    const uploaded = await uploadPublicAsset({
      getBaseUrl: () => baseUrl,
      getToken: () => { check(); return ports.token(); },
      fetchImpl: (url, init) => ports.outboundFetch(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }, () => {
        try { signal.throwIfAborted(); check(); }
        catch (error) { denied = error; throw error; }
        if (init?.method === 'PUT') putDispatched = true;
      }),
    }, { scene: 'avatar', contentType: image.mimeType, body: image.data });
    if (denied) throw denied;
    if (putDispatched && !uploaded.ok && (uploaded.status === 0 || uploaded.status >= 500)) {
      checkDelivery();
      throwIpcError('RESULT_UNKNOWN', 'The group avatar upload reply could not be verified');
    }
    check();
    if (!uploaded.ok) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
    return uploaded.publicUrl;
  };
}

export function createCloudChatRoomsCore(ports: CloudChatRoomsPorts) {
  const receipts = new ChatOperationReceipts();
  const uploadAvatar = createGroupAvatarUploader(ports);
  const validateAndUploadAvatar = (ctx: CloudChatCallContext, room: string, image: Parameters<typeof uploadAvatar>[0]) =>
    uploadAvatar(image, () => ctx.authority.assertWritable(room), ctx.signal, () => ctx.authority.assertDeliveryCurrent(room));

  async function applyMaskOfflineState(ctx: CloudChatCallContext, groupId: string, state: ChatMaskState): Promise<ChatMaskState> {
    if (!ctx.identity.personalMask || state.status !== 'enabled' || !state.settings.companionId) return state;
    const selected = ctx.identity.actors.find(actor => actor.id === state.settings.companionId);
    if (selected && (!selected.homeDeviceId || selected.homeDeviceId === ctx.identity.selfDeviceId)) {
      const profiles = selected.externalId ? await ports.readLocalProfiles([selected.externalId]) : [];
      ctx.authority.assertDeliveryCurrent(groupId);
      const local = profiles.find(profile => profile.id === selected.externalId);
      const claimable = !selected.disabled && local?.status === 'active'
        && (ports.companionCanClaim ? ports.companionCanClaim(local.id) : true);
      return claimable ? state : { ...state, status: 'offline' };
    }
    if (selected?.homeDeviceId && ports.listCompanionDevices) {
      const devices = await ports.listCompanionDevices();
      ctx.authority.assertDeliveryCurrent(groupId);
      if (!devices.some(device => device.deviceId === selected.homeDeviceId && device.online)) {
        return { ...state, status: 'offline' };
      }
    }
    return state;
  }

  function makeOperations(ctx: CloudChatCallContext, boundRoom?: string) {
    let committed = false;
    let latestSnapshot = ctx.snapshot;
    const localStatuses = new Map<string, string>();
    const read = async <T>(route: string, actorId?: string): Promise<T> => {
      const check = () => { ctx.signal.throwIfAborted(); ctx.authority.assertDeliveryCurrent(boundRoom); };
      check();
      const value = await ports.request<T>(route, ctx.signal, 'GET', undefined, actorId, check, true, undefined, check);
      check();
      return value;
    };
    const write = async <T>(
      route: string,
      method: 'POST' | 'PATCH' | 'DELETE',
      body?: unknown,
      actorId?: string,
      beforeSend?: Check,
    ): Promise<T> => {
      let dispatched = false;
      let commit: (() => void) | undefined;
      const beforeHop = () => { ctx.signal.throwIfAborted(); ctx.authority.assertWritable(boundRoom); };
      const beforeDispatch = () => {
        beforeHop();
        beforeSend?.();
        commit = ctx.onDispatch(route, method, body);
        dispatched = true;
      };
      beforeHop();
      try {
        const value = await ports.request<T>(route, ctx.signal, method, body, actorId, beforeHop, false, undefined, beforeDispatch, true);
        if (dispatched) { dispatched = false; commit?.(); }
        committed = true;
        ctx.authority.assertDeliveryCurrent(boundRoom);
        return value;
      } catch (error) {
        if (error instanceof RequestNotSentError) throw error.cause ?? error;
        if (dispatched && !(error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
          ctx.authority.assertDeliveryCurrent(boundRoom);
          throwIpcError('RESULT_UNKNOWN', 'The group write was dispatched without a verifiable receipt');
        }
        throw error;
      }
    };
    const chatApi: ChatRequest = <T>(route: string, method = 'GET', body?: unknown, actorId?: string) => (
      method === 'GET' ? read<T>(route, actorId) : write<T>(route, method as 'POST' | 'PATCH' | 'DELETE', body, actorId)
    );
    const loadSnapshot = async (groupId: string, allowDirect = false): Promise<Snapshot> => {
      if (latestSnapshot && latestSnapshot.room.id === groupId
        && (allowDirect ? latestSnapshot.room.kind === 'direct' : isGroupRoom(latestSnapshot.room))) {
        return latestSnapshot;
      }
      const value = await readChatSnapshot(route => read(route), groupId);
      if (allowDirect ? value.room.kind !== 'direct' : !isGroupRoom(value.room)) throw new Error('NOT_A_GROUP');
      latestSnapshot = value;
      return value;
    };
    let wroteReadState = false;
    const makeManagement = (groupId?: string, allowDirect = false) => {
      wroteReadState = false;
      return createChatGroupManagement({
        request: groupId ? chatApi : unsupported,
        snapshot: () => groupId ? loadSnapshot(groupId, allowDirect) : unsupported(),
        recentSnapshot: () => groupId ? loadSnapshot(groupId, allowDirect) : unsupported(),
        cachedSnapshot: () => undefined,
        selfId: () => ctx.identity.self,
        selfDeviceId: () => ctx.identity.selfDeviceId,
        assistantActorId: () => ctx.identity.assistant,
        actors: () => ctx.identity.actors,
        localStatus: actor => localStatuses.get(actor.externalId),
        capabilities: () => ({ ...ctx.identity.capabilities, groupAssistant: ctx.identity.assistant !== null }),
        writeReadState: groupId ? async (roomId, body) => {
          wroteReadState = true;
          const reply = await write(`/conversations/${roomId}/read`, 'POST', body);
          if (ctx.canFinalize()) {
            if (ports.onReadStateChanged) await ports.onReadStateChanged(roomId, body, reply, () => ctx.canFinalize(), { reader: ctx.identity });
            else ports.onChanged?.(roomId);
          }
          return reply;
        } : unsupported,
      });
    };
    const shareAccess = (room: string | undefined, check: Check) => ({
      assertWritable: check,
      assertDeliveryCurrent: () => ctx.authority.assertDeliveryCurrent(room),
      signal: ctx.signal,
    });
    const invites = createInvitePreview({
      resolveShare: (shareId, check) => ports.shares.resolveChatInviteShare(shareId, shareAccess(boundRoom, check)),
      post: unsupported,
    });
    const authority: RoomAuthority = {
      principal: JSON.stringify([ctx.authority.principal, ctx.document, ctx.revision]),
      requestId: ctx.authority.requestId,
      receiptLifetime: ctx.authority.receiptLifetime,
      assertReadable(room) {
        const target = boundRoom === undefined ? undefined : (room ?? boundRoom);
        ctx.signal.throwIfAborted();
        ctx.authority.assertDeliveryCurrent(target);
      },
      assertWritable(room) {
        const target = boundRoom === undefined ? undefined : (room ?? boundRoom);
        ctx.signal.throwIfAborted();
        ctx.authority.assertDeliveryCurrent(target);
        if (committed && !ctx.canFinalize()) throw new Error('HOLD_ADVANCED');
        ctx.authority.assertWritable(target);
      },
    };
    const roomPorts: ChatRoomPorts = {
      status: () => ({ enabled: false, connected: false }),
      async registerForeground() {
        const botIds = ctx.identity.actors.flatMap(actor => actor.kind === 'bot' && actor.externalId ? [actor.externalId] : []);
        const profiles = await ports.readLocalProfiles(botIds);
        ctx.authority.assertDeliveryCurrent(boundRoom);
        localStatuses.clear();
        for (const profile of profiles) localStatuses.set(profile.id, profile.status);
      },
      ownedBots: () => ({
        bots: makeManagement().ownedBots().map(bot => ({
          actorId: bot.actorId,
          ...(bot.botId !== undefined ? { botId: bot.botId } : {}),
          name: bot.name,
          ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
          ...(bot.homeDeviceId !== undefined ? { homeDeviceId: bot.homeDeviceId } : {}),
        })),
      }),
      projections: {
        async mask(input) {
          if (!ctx.identity.supportsMaskHistory) throw new Error('UNSUPPORTED_OPERATION');
          const rawState = await read<ChatMaskState>(`/conversations/${input.groupId}/mask`);
          return { state: await applyMaskOfflineState(ctx, input.groupId, rawState) };
        },
        async mentions(input) {
          if (!ctx.identity.supportsMaskHistory) throw new Error('UNSUPPORTED_OPERATION');
          if ((input.history || input.originalId !== undefined) && !ctx.identity.supportsPersonalMentionHistory) {
            throw new Error('UNSUPPORTED_OPERATION');
          }
          if (input.originalId !== undefined) {
            const msg = await read<Message>(`/conversations/${input.groupId}/messages/${input.originalId}`);
            return {
              mentions: [] as ChatMaskMention[],
              hasMore: false,
              original: { messageId: msg.id, authorName: msg.author.name, text: msg.deleted ? '' : bodyText(msg), deleted: msg.deleted },
            };
          }
          const scope = ctx.identity.supportsPersonalMentionHistory
            ? `&scope=${input.history ? 'personal-history' : 'personal-unread'}` : '';
          const page = await read<{
            messages: Array<Message & { reply?: { content: Message['content']; maskAttribution: NonNullable<Message['maskAttribution']> } | null }>;
            hasMore: boolean;
          }>(`/conversations/${input.groupId}/mentions?limit=100${scope}${input.before ? `&before=${input.before}` : ''}`);
          return {
            mentions: page.messages.map(msg => ({
              messageId: msg.id,
              sequence: msg.seq,
              ...(msg.threadRootId ? { threadRootId: msg.threadRootId } : {}),
              authorName: msg.author.name,
              text: bodyText(msg),
              ...(msg.reply ? {
                reply: {
                  companion: msg.reply.maskAttribution.companion,
                  text: msg.reply.content.map(block => block.text ?? block.fallback ?? block.caption ?? '').join('\n'),
                },
              } : {}),
            })),
            hasMore: page.hasMore,
          };
        },
        thread: unsupported,
        listThreads: unsupported,
        readers: unsupported,
        reactorsPage: unsupported,
      },
      async mutateMask(input, beforeSend) {
        if (!ctx.identity.supportsMaskHistory || !ctx.identity.personalMask || !input.action) {
          throw new Error('UNSUPPORTED_OPERATION');
        }
        const opId = chatOperationId.parse(input.operationId);
        const next = await write<ChatMaskState>(`/conversations/${input.groupId}/mask`, 'POST', { ...input.action, operationId: opId }, undefined, beforeSend);
        if (ctx.canFinalize() && input.action.type === 'participate') ports.onCheckRoomLeases?.(input.groupId, 'own');
        return { state: await applyMaskOfflineState(ctx, input.groupId, next) };
      },
      async markMentions(input, beforeSend) {
        if (!ctx.identity.supportsMaskHistory) throw new Error('UNSUPPORTED_OPERATION');
        const opId = chatOperationId.parse(input.operationId);
        await write(`/conversations/${input.groupId}/mentions/read`, 'POST', { operationId: opId, messageIds: input.readIds }, undefined, beforeSend);
      },
      async react(input, operationId, beforeSend) {
        await loadSnapshot(input.groupId);
        await write(`/conversations/${input.groupId}/messages/${input.messageId}/reactions`, 'POST', {
          operationId, emoji: input.emoji, present: input.present,
        }, undefined, beforeSend);
      },
      async invitation(room) {
        const snapshot = await loadSnapshot(room);
        const address = chatGroupPublicAddress(snapshot.room, ctx.identity.capabilities.supportsPublicAddress);
        if (address) return { publicLink: `${ports.shares.chatInviteShareBase()}/g/${address}` };
        const actor = chatGroupInvitationActor(
          snapshot.members,
          ctx.identity.self,
          ctx.identity.capabilities.supportsJoinControl && snapshot.room.kind === 'group'
            ? resolveBotGroupMemberInvitePermission({
              memberInvitePermission: snapshot.room.member_invite_permission,
              allowMemberInvites: snapshot.room.allow_member_invites,
            })
            : (ctx.identity.capabilities.supportsMemberInvites && snapshot.room.allow_member_invites === true),
        );
        if (actor) ports.shares.chatInviteShareBase();
        return { actor: actor ?? undefined };
      },
      async issueInvite(room, operationId, actor, beforeSend) {
        return inviteResponse(
          z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ...inviteFields }).refine(validInvite),
          await write(`/conversations/${room}/invite-links`, 'POST', { operationId }, actor, beforeSend),
        );
      },
      shareInvite(room, token, actor, beforeSend) {
        return ports.shares.createChatInviteShare(room, token, actor, shareAccess(room, beforeSend));
      },
      resolveToken: (link, check) => invites.token(link, check),
      preview: unsupported,
      async accept(target, operationId, beforeSend, options) {
        type AcceptReply = { groupId?: unknown; status?: unknown; requestId?: unknown; expiresAt?: unknown };
        const mode = options?.mode === 'request' ? 'request' : 'accept';
        const note = mode === 'request'
          ? normalizeBotGroupJoinNote(options?.note, BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS)
          : undefined;
        const accepted = mode === 'request'
          ? ('address' in target
            ? await write<AcceptReply>('/public-addresses/request', 'POST', { address: target.address, operationId, ...(note ? { note } : {}) }, undefined, beforeSend)
            : await write<AcceptReply>('/invite-links/request', 'POST', { token: target.token, operationId, ...(note ? { note } : {}) }, undefined, beforeSend))
          : ('address' in target
            ? await write<AcceptReply>('/public-addresses/join', 'POST', { address: target.address, operationId }, undefined, beforeSend)
            : await write<AcceptReply>('/invite-links/accept', 'POST', { token: target.token, operationId }, undefined, beforeSend));
        const groupId = chatId.parse(accepted?.groupId);
        const rawStatus = accepted?.status;
        if (rawStatus !== undefined && rawStatus !== 'joined' && rawStatus !== 'pending') {
          throw new Error('CHAT_RESPONSE_INVALID');
        }
        if (mode === 'request' && rawStatus !== 'joined' && rawStatus !== 'pending') {
          throw new Error('CHAT_RESPONSE_INVALID');
        }
        const rawRequestId = accepted?.requestId;
        if (rawRequestId !== undefined && (typeof rawRequestId !== 'string' || rawRequestId.length === 0)) {
          throw new Error('CHAT_RESPONSE_INVALID');
        }
        const rawExpiresAt = accepted?.expiresAt;
        if (rawExpiresAt !== undefined && rawExpiresAt !== null
          && (typeof rawExpiresAt !== 'string' || !Number.isFinite(Date.parse(rawExpiresAt)))) {
          throw new Error('CHAT_RESPONSE_INVALID');
        }
        return {
          groupId,
          ...(rawStatus !== undefined ? { status: rawStatus } : {}),
          ...(rawRequestId !== undefined ? { requestId: rawRequestId } : {}),
          ...(rawExpiresAt !== undefined ? { expiresAt: rawExpiresAt } : {}),
        };
      },
      async revoke(room, token, operationId, actor, beforeSend) {
        try {
          return inviteResponse(
            z.object({ revoked: z.literal(true) }),
            await write(`/conversations/${room}/invite-links/revoke`, 'POST', { token, operationId }, actor, beforeSend),
          );
        } catch (error) {
          if (error instanceof ChatResponseError && error.status === 404
            && ['REQUEST_FAILED', 'NOT_FOUND'].includes(error.message)) {
            throw new Error('INVITE_REVOKE_UNSUPPORTED');
          }
          throw error;
        }
      },
      notifyRevoke: (shareId, check) => ports.shares.notifyChatInviteRevoked(shareId, shareAccess(boundRoom, check)),
      changed: room => { if (ctx.canFinalize()) ports.onChanged?.(room); },
      joined: room => {
        if (ctx.canFinalize()) {
          ports.onSubscribeRoom?.(room);
          ports.onChanged?.(room);
        }
      },
      async manage(input, _operationId, beforeSend) {
        const { groupId, action } = input;
        const personalList = ports.personalList();
        const caps = ctx.identity.capabilities;
        if (action.type === 'retryAttachment') {
          if (personalList.hidden(groupId)) throw new Error('CONVERSATION_NOT_FOUND');
          if (!ports.retryAttachment) throw new Error('CHAT_UNAVAILABLE');
          beforeSend();
          const next = await ports.retryAttachment(groupId, action.mediaId, action.name ?? '', () => {
            ctx.signal.throwIfAborted();
            ctx.authority.assertWritable(groupId);
          });
          if (next && ctx.canFinalize()) ports.onAttachmentsChanged?.(groupId, { [next.id]: next });
          return {};
        }
        if (action.type === 'assistantDevice') {
          await write(`/conversations/${groupId}/assistant-device`, 'POST', { operationId: randomUUID(), deviceId: action.deviceId }, undefined, beforeSend);
          if (ctx.canFinalize()) ports.onChanged?.(groupId);
          return {};
        }
        if (action.type === 'cancelAssistantDeviceWait') {
          if (!ctx.identity.boundAssistantDevice) throw new Error('CHAT_UNAVAILABLE');
          const [snapshot, executions] = await Promise.all([
            loadSnapshot(groupId),
            read<RoomExecution[]>(`/conversations/${groupId}/executions`),
          ]);
          const execution = executions.find(candidate => candidate.id === action.executionId);
          if (!execution || !['queued', 'needs_input'].includes(execution.status)) return {};
          const bot = snapshot.members.find(member => member.id === execution.bot_id)
            ?? { id: execution.bot_id, kind: 'bot', assistant: false };
          const isAssistant = bot.kind === 'bot' && (bot.assistant === true || bot.id === ctx.identity.assistant);
          if (!isAssistant || execution.requester_id !== ctx.identity.self) throw new Error('ROLE_REQUIRED');
          if (typeof execution.source_message_id === 'string' && execution.source_message_id && ctx.canFinalize()) {
            ports.onCancelMessageEdits?.(groupId, execution.source_message_id);
          }
          const epoch = botGroupStopRunEpoch(execution);
          await write(`/conversations/${groupId}/executions/${execution.id}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`,
            'POST', { operationId: randomUUID(), action: 'stop' }, undefined, beforeSend);
          if (ctx.canFinalize()) ports.onChanged?.(groupId);
          return {};
        }
        if (action.type === 'avatar') {
          if (!caps.supportsMemberAvatar) throw new Error('CHAT_UNAVAILABLE');
          const snapshot = await loadSnapshot(groupId);
          const member = snapshot.members.find(candidate => candidate.id === action.actorId && candidate.state === 'joined');
          if (!member || (member.id !== ctx.identity.self && member.ownerActorId !== ctx.identity.self)) {
            throw new Error('ACTOR_NOT_OWNED');
          }
          if (action.avatar.type === 'keep') return {};
          const avatar = action.avatar.type === 'set' ? await validateAndUploadAvatar(ctx, groupId, action.avatar) : null;
          await write(`/conversations/${groupId}/nickname`, 'POST', { operationId: randomUUID(), actorId: action.actorId, avatar }, undefined, beforeSend);
          if (ctx.canFinalize()) ports.onChanged?.(groupId);
          return {};
        }
        if (action.type === 'hide') {
          if (!caps.supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
          beforeSend();
          await personalList.setHidden(chatApi, groupId, true, randomUUID());
          if (ctx.canFinalize()) ports.onChanged?.(groupId);
          const listState = personalList.get(groupId);
          return listState ? { listState } : {};
        }
        const management = makeManagement(groupId, action.type === 'read' && action.conversationKind === 'direct');
        if (action.type === 'groupAvatar') {
          if (!caps.supportsGroupAvatar) throw new Error('CHAT_UNAVAILABLE');
          const avatar = action.avatar.type === 'set' ? await validateAndUploadAvatar(ctx, groupId, action.avatar) : null;
          beforeSend();
          await management.setGroupAvatar(groupId, avatar);
          if (ctx.canFinalize()) ports.onChanged?.(groupId);
          return {};
        }
        beforeSend();
        const managed = await management.manage(groupId, action);
        if (action.type === 'read') {
          if (!wroteReadState && ctx.canFinalize() && latestSnapshot?.room.id === groupId && ports.onReadStateChanged) {
            const main = latestSnapshot.reads?.find(entry => entry.thread_key === 'main');
            if (main && /^\d{1,30}$/.test(main.read_seq) && BigInt(main.read_seq) > 0n) {
              const markedUnread = (main as { marked_unread?: unknown }).marked_unread;
              await ports.onReadStateChanged(groupId, { readSeq: main.read_seq }, {
                readSeq: main.read_seq,
                ...(typeof main.following === 'boolean' ? { following: main.following } : {}),
                ...(typeof main.muted === 'boolean' ? { muted: main.muted } : {}),
                ...(typeof markedUnread === 'boolean' ? { markedUnread } : {}),
                ...(main.notification_scope === 'all' || main.notification_scope === 'mentions' || main.notification_scope === null
                  ? { notificationScope: main.notification_scope }
                  : {}),
              }, () => ctx.canFinalize(), { emitOnlyIfChanged: true, reader: ctx.identity });
            }
          }
          return {};
        }
        if (action.type === 'notifications') return {};
        if (action.type === 'listJoinRequests') {
          const listed = managed as { joinRequests?: ChatJoinRequestPage } | undefined;
          return listed?.joinRequests ? { joinRequests: listed.joinRequests } : {};
        }
        if (action.type === 'withdrawJoinRequest') return {};
        if (action.type === 'decideJoinRequest') {
          const decided = managed as { decidedBy?: unknown; finalStatus?: unknown } | undefined;
          if (ctx.canFinalize()) ports.onChanged?.(groupId);
          return {
            ...(typeof decided?.decidedBy === 'string' || decided?.decidedBy === null ? { decidedBy: decided.decidedBy } : {}),
            ...(typeof decided?.finalStatus === 'string' ? { finalStatus: decided.finalStatus } : {}),
          };
        }
        if (action.type === 'dissolve') {
          let mergedHidden = false;
          if (managed && typeof managed === 'object' && 'listState' in managed && (managed as { listState?: unknown }).listState) {
            try {
              personalList.merge((managed as { listState?: unknown }).listState);
              mergedHidden = personalList.hidden(groupId);
            } catch {}
          }
          if (!mergedHidden && caps.supportsListRemoval && ctx.canFinalize()) {
            await personalList.setHidden(chatApi, groupId, true, randomUUID()).catch(() => undefined);
          }
          if (ctx.canFinalize()) {
            await ports.onCleanupDetachedRoom?.(groupId, 'dissolved');
            ports.onChanged?.(groupId);
          }
          const listState = personalList.get(groupId);
          return (caps.supportsListRemoval || mergedHidden) && listState ? { listState } : {};
        }
        if (action.type === 'member' && action.action === 'leave' && action.actorId === ctx.identity.self) {
          if (ctx.canFinalize()) {
            await ports.onCleanupDetachedRoom?.(groupId, 'left');
            ports.onChanged?.(groupId);
          }
          return {};
        }
        if (action.type === 'archive' && action.archived && ctx.canFinalize()) {
          ports.onCheckRoomLeases?.(groupId);
        }
        if (ctx.canFinalize()) ports.onChanged?.(groupId);
        return {};
      },
      reactorMembers: unsupported,
      reactorPage: unsupported,
      markThread: unsupported,
      group: {
        isLocal: () => false, local: unsupported, hidden: () => false, canDisplayCached: () => false,
        cached: unsupported, detail: unsupported, save: unsupported, forget: unsupported, missingOrDenied: () => false,
      },
    };
    return createChatRoomOperations(roomPorts, authority, receipts);
  }

  async function runWrapped<T extends object>(ctx: CloudChatCallContext, room: string | undefined, fn: () => Promise<T>): Promise<ChatServerResult<T>> {
    try {
      const value = await fn();
      ctx.authority.assertDeliveryCurrent(room);
      return { ok: true, ...value };
    } catch (error) {
      if (isIpcError(error)) throw error;
      ctx.authority.assertDeliveryCurrent(room);
      return formatChatResultError(error);
    }
  }

  return {
    ownedBots: (ctx: CloudChatCallContext) => runWrapped(ctx, undefined, () => makeOperations(ctx).ownedBots()),
    mask: (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = maskInputSchema.safeParse(raw);
      if (!parsed.success) return Promise.resolve(formatChatResultError(parsed.error));
      return runWrapped(ctx, parsed.data.groupId, () => makeOperations(ctx, parsed.data.groupId).mask(parsed.data));
    },
    mentions: (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = mentionsInputSchema.safeParse(raw);
      if (!parsed.success) return Promise.resolve(formatChatResultError(parsed.error));
      return runWrapped(ctx, parsed.data.groupId, () => makeOperations(ctx, parsed.data.groupId).mentions(parsed.data));
    },
    react: (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = reactInputSchema.safeParse(raw);
      if (!parsed.success) return Promise.resolve(formatChatResultError(parsed.error));
      return runWrapped(ctx, parsed.data.groupId, () => makeOperations(ctx, parsed.data.groupId).react(parsed.data));
    },
    createInvite: (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = createInviteInputSchema.safeParse(raw);
      if (!parsed.success) return Promise.resolve(formatChatResultError(parsed.error));
      return runWrapped(ctx, parsed.data.groupId, () => makeOperations(ctx, parsed.data.groupId).createInvite(parsed.data));
    },
    revokeInvite: (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = revokeInviteInputSchema.safeParse(raw);
      if (!parsed.success) return Promise.resolve(formatChatResultError(parsed.error));
      return runWrapped(ctx, parsed.data.groupId, () => makeOperations(ctx, parsed.data.groupId).revokeInvite(parsed.data));
    },
    acceptInvite: (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = acceptInviteInputSchema.safeParse(raw);
      if (!parsed.success) return Promise.resolve(formatChatResultError(parsed.error));
      return runWrapped(ctx, undefined, () => makeOperations(ctx).acceptInvite(parsed.data));
    },
    manage: async (ctx: CloudChatCallContext, raw: unknown) => {
      const parsed = manageInputSchema.safeParse(decodeWireAvatarAction(raw));
      if (!parsed.success) return formatChatResultError(parsed.error);
      const boundRoom = parsed.data.action.type === 'withdrawJoinRequest' ? undefined : parsed.data.groupId;
      return runWrapped(ctx, boundRoom, () => makeOperations(ctx, boundRoom).manage(parsed.data));
    },
  };
}
