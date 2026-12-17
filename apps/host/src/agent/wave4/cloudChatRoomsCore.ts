import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BOT_GROUP_PERSONAL_REPLIES_ENABLED,
  botGroupStopRunEpoch,
  type BotGroupAttachment,
  type ChatMaskMention,
  type ChatMaskSettings,
  type ChatMaskState,
  type ChatServerResult,
} from '@cindy/maker-shared/botGroupChat';
import { chatGroupInvitationActor } from '@cindy/maker-shared/botGroupPresentation';
import type { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { parseChatInvitationShareId, parseGroupPublicAddress } from '@cindy/device-link';
import { AVATAR_MAX_BYTES, AVATAR_UPLOAD_MAX_EDGE_PX, readAvatarDimensions } from '../../../../desktop/src/main/profileEdit.js';
import { uploadPublicAsset } from '../../../../desktop/src/main/ossPublicUpload.js';
import { getSharp } from '../../../../desktop/src/main/utils/lazySharp.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { RequestNotSentError } from '../../../../desktop/src/main/serverApiClient.js';
import { ChatOperationReceipts, type RoomAuthority } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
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
const maskActionSchema = z.union([
  z.object({ type: z.literal('save'), expectedRevision: z.number().int().nonnegative(), settings: maskSettingsSchema }).strict(),
  z.object({ type: z.enum(['participate', 'resume', 'stop', 'digest']) }).strict(),
]);
const maskInputSchema = z.object({
  groupId: chatId,
  action: maskActionSchema.optional(),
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
  groupId: chatId,
  messageId: chatId,
  emoji: z.string().min(1).max(128),
  present: z.boolean(),
}).strict();
const createInviteInputSchema = z.object({
  groupId: chatId,
  clientId: chatOperationId,
}).strict();
const revokeInviteInputSchema = z.object({
  groupId: chatId,
  link: z.string(),
  clientId: z.string().uuid(),
}).strict();
const acceptInviteInputSchema = z.object({
  link: z.string().min(1).max(2048),
  clientId: chatOperationId,
}).strict();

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
  const record = raw as { groupId?: unknown; action?: unknown };
  const action = record.action;
  if (!action || typeof action !== 'object' || Array.isArray(action)) return raw;
  const typed = action as { type?: unknown; avatar?: unknown };
  if (typed.type !== 'avatar' && typed.type !== 'groupAvatar') return raw;
  const avatar = typed.avatar;
  if (!avatar || typeof avatar !== 'object' || Array.isArray(avatar)) return raw;
  const set = avatar as { type?: unknown; data?: unknown; mimeType?: unknown };
  if (set.type !== 'set' || typeof set.data !== 'string') return raw;
  const data = Buffer.from(set.data, 'base64');
  if (data.byteLength > AVATAR_MAX_BYTES || data.toString('base64') !== set.data) {
    throwIpcError('INVALID_PARAMS', 'Invalid group avatar byte encoding');
  }
  return { ...record, action: { ...typed, avatar: { ...set, data } } };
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

export function createCloudChatRoomsCore(ports: CloudChatRoomsPorts) {
  const receipts = new ChatOperationReceipts();
  const decodeAvatar = ports.decodeAvatar ?? defaultDecodeAvatar;

  async function validateAndUploadAvatar(
    ctx: CloudChatCallContext,
    room: string,
    image: { type: 'set'; data: Uint8Array; mimeType: string },
  ): Promise<string> {
    if (image.data.byteLength === 0 || image.data.byteLength > AVATAR_MAX_BYTES) {
      throw new Error('INVALID_PARAMS');
    }
    const sig = AVATAR_SIGNATURES[image.mimeType];
    if (!sig || image.data.byteLength < sig.length || !sig.every((byte, index) => image.data[index] === byte)) {
      throw new Error('INVALID_PARAMS');
    }
    const declared = readAvatarDimensions(image.data, image.mimeType);
    if (!declared || declared.width < 1 || declared.height < 1
      || declared.width > AVATAR_UPLOAD_MAX_EDGE_PX || declared.height > AVATAR_UPLOAD_MAX_EDGE_PX) {
      throw new Error('INVALID_PARAMS');
    }
    const decoded = await decodeAvatar({ buffer: image.data, mimeType: image.mimeType });
    if (!decoded || decoded.width !== declared.width || decoded.height !== declared.height) {
      throw new Error('INVALID_PARAMS');
    }
    ctx.authority.assertWritable(room);
    const baseUrl = ports.ossBaseUrl();
    if (!baseUrl) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
    let denied: unknown;
    let putDispatched = false;
    const uploaded = await uploadPublicAsset({
      getBaseUrl: () => baseUrl,
      getToken: () => { ctx.authority.assertWritable(room); return ports.token(); },
      fetchImpl: (url, init) => ports.outboundFetch(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([ctx.signal, init.signal]) : ctx.signal,
      }, () => {
        try {
          ctx.signal.throwIfAborted();
          ctx.authority.assertWritable(room);
        } catch (error) {
          denied = error;
          throw error;
        }
        if (init?.method === 'PUT') putDispatched = true;
      }),
    }, { scene: 'avatar', contentType: image.mimeType, body: image.data });
    if (denied) throw denied;
    if (putDispatched && !uploaded.ok && (uploaded.status === 0 || uploaded.status >= 500)) {
      ctx.authority.assertDeliveryCurrent(room);
      throwIpcError('RESULT_UNKNOWN', 'The group avatar upload reply could not be verified');
    }
    ctx.authority.assertWritable(room);
    if (!uploaded.ok) throw new Error('PROFILE_AVATAR_UPLOAD_FAILED');
    return uploaded.publicUrl;
  }

  function makeRequester(ctx: CloudChatCallContext, room?: string) {
    const read = async <T>(route: string, actorId?: string): Promise<T> => {
      const check = () => { ctx.signal.throwIfAborted(); ctx.authority.assertDeliveryCurrent(room); };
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
    ): Promise<T> => {
      let dispatched = false;
      let commit: (() => void) | undefined;
      const beforeHop = () => {
        ctx.signal.throwIfAborted();
        ctx.authority.assertWritable(room);
      };
      const beforeDispatch = () => {
        beforeHop();
        commit = ctx.onDispatch(route, method, body);
        dispatched = true;
      };
      beforeHop();
      try {
        const value = await ports.request<T>(route, ctx.signal, method, body, actorId, beforeHop, false, undefined, beforeDispatch, true);
        if (dispatched) {
          dispatched = false;
          commit?.();
        }
        ctx.authority.assertDeliveryCurrent(room);
        return value;
      } catch (error) {
        if (error instanceof RequestNotSentError) throw error.cause ?? error;
        if (dispatched && !(error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408)) {
          ctx.authority.assertDeliveryCurrent(room);
          throwIpcError('RESULT_UNKNOWN', 'The group write was dispatched without a verifiable receipt');
        }
        throw error;
      }
    };

    const chatApi: ChatRequest = <T>(route: string, method = 'GET', body?: unknown, actorId?: string) => (
      method === 'GET' ? read<T>(route, actorId) : write<T>(route, method as 'POST' | 'PATCH' | 'DELETE', body, actorId)
    );

    return { read, write, chatApi };
  }

  async function runOnce<T>(
    ctx: CloudChatCallContext,
    room: string | undefined,
    id: string,
    method: string,
    digestInput: unknown,
    stageName: string,
    execute: () => Promise<T>,
  ): Promise<T> {
    ctx.authority.assertDeliveryCurrent(room);
    const stages = receipts.stages(ctx.authority, id, method, digestInput);
    const existing = stages.get(stageName);
    if (existing) {
      const value = await existing.result;
      ctx.authority.assertDeliveryCurrent(room);
      return value as T;
    }
    ctx.authority.assertWritable(room);
    let dispatched = false;
    const entry = {
      uncertain: false,
      result: Promise.resolve().then(async () => {
        dispatched = true;
        return execute();
      }).catch(error => {
        if (isIpcError(error) && error.code === 'RESULT_UNKNOWN') {
          entry.uncertain = true;
        } else if (!dispatched || !(isIpcError(error) && error.code === 'RESULT_UNKNOWN')) {
          stages.delete(stageName);
        }
        throw error;
      }),
    };
    stages.set(stageName, entry);
    const value = await entry.result;
    ctx.authority.assertDeliveryCurrent(room);
    return value;
  }

  async function resolveInviteToken(ctx: CloudChatCallContext, link: string, room?: string): Promise<string> {
    const check = () => { ctx.signal.throwIfAborted(); ctx.authority.assertDeliveryCurrent(room); };
    const invites = createInvitePreview({
      resolveShare: (shareId, assertCurrent) => ports.shares.resolveChatInviteShare(shareId, {
        assertWritable: assertCurrent,
        assertDeliveryCurrent: assertCurrent,
        signal: ctx.signal,
      }),
      post: () => Promise.reject(new Error('UNSUPPORTED_OPERATION')),
    });
    return invites.token(link, check);
  }

  async function runWrapped<T extends object>(ctx: CloudChatCallContext, room: string | undefined, fn: () => Promise<T>): Promise<ChatServerResult<T>> {
    try {
      const value = await fn();
      ctx.authority.assertDeliveryCurrent(room);
      return { ok: true, ...value };
    } catch (error) {
      if (isIpcError(error)) throw error;
      try { ctx.authority.assertDeliveryCurrent(room); }
      catch (authError) { throw authError; }
      return formatChatResultError(error);
    }
  }

  async function ownedBots(ctx: CloudChatCallContext) {
    return runWrapped(ctx, undefined, async () => {
      const botIds = ctx.identity.actors.flatMap(actor => actor.kind === 'bot' && actor.externalId ? [actor.externalId] : []);
      const profiles = await ports.readLocalProfiles(botIds);
      ctx.authority.assertDeliveryCurrent(undefined);
      const statuses = new Map(profiles.map(profile => [profile.id, profile.status]));
      const management = createChatGroupManagement({
        request: () => Promise.reject(new Error('UNSUPPORTED_OPERATION')),
        snapshot: () => Promise.reject(new Error('UNSUPPORTED_OPERATION')),
        recentSnapshot: () => Promise.reject(new Error('UNSUPPORTED_OPERATION')),
        cachedSnapshot: () => undefined,
        writeReadState: () => Promise.reject(new Error('UNSUPPORTED_OPERATION')),
        selfId: () => ctx.identity.self,
        selfDeviceId: () => ctx.identity.selfDeviceId,
        assistantActorId: () => ctx.identity.assistant,
        actors: () => ctx.identity.actors,
        localStatus: actor => statuses.get(actor.externalId),
        capabilities: () => ctx.identity.capabilities,
      });
      const bots = management.ownedBots().map(bot => ({
        actorId: bot.actorId,
        ...(bot.botId !== undefined ? { botId: bot.botId } : {}),
        name: bot.name,
        ...(bot.avatar !== undefined ? { avatar: bot.avatar } : {}),
        ...(bot.homeDeviceId !== undefined ? { homeDeviceId: bot.homeDeviceId } : {}),
      }));
      return { bots };
    });
  }

  async function mask(ctx: CloudChatCallContext, raw: unknown) {
    const parsed = maskInputSchema.safeParse(raw);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const input = parsed.data;
    return runWrapped(ctx, input.groupId, async () => {
      if (!ctx.identity.supportsMaskHistory || (input.action && !ctx.identity.personalMask)) {
        throw new Error('UNSUPPORTED_OPERATION');
      }
      const { read, write } = makeRequester(ctx, input.groupId);
      const route = `/conversations/${input.groupId}/mask`;
      let state: ChatMaskState;
      if (!input.action) {
        state = await read<ChatMaskState>(route);
      } else {
        const opId = chatOperationId.parse(input.operationId);
        state = await runOnce(
          ctx,
          input.groupId,
          opId,
          'cloud-mask',
          [input.groupId, input.action, ctx.document, ctx.revision],
          'mutate',
          async () => {
            const next = await write<ChatMaskState>(route, 'POST', { ...input.action, operationId: opId });
            if (ctx.canFinalize()) {
              if (input.action!.type === 'participate') ports.onCheckRoomLeases?.(input.groupId, 'own');
              ports.onChanged?.(input.groupId);
            }
            return next;
          },
        );
      }
      if (ctx.identity.personalMask && state.status === 'enabled' && state.settings.companionId) {
        const selected = ctx.identity.actors.find(actor => actor.id === state.settings.companionId);
        if (selected && (!selected.homeDeviceId || selected.homeDeviceId === ctx.identity.selfDeviceId)) {
          const profiles = selected.externalId ? await ports.readLocalProfiles([selected.externalId]) : [];
          ctx.authority.assertDeliveryCurrent(input.groupId);
          const local = profiles.find(profile => profile.id === selected.externalId);
          const claimable = !selected.disabled && local?.status === 'active'
            && (ports.companionCanClaim ? ports.companionCanClaim(local.id) : true);
          if (!claimable) state = { ...state, status: 'offline' };
        } else if (selected?.homeDeviceId && ports.listCompanionDevices) {
          const devices = await ports.listCompanionDevices();
          ctx.authority.assertDeliveryCurrent(input.groupId);
          if (!devices.some(device => device.deviceId === selected.homeDeviceId && device.online)) {
            state = { ...state, status: 'offline' };
          }
        }
      }
      return { state };
    });
  }

  async function mentions(ctx: CloudChatCallContext, raw: unknown) {
    const parsed = mentionsInputSchema.safeParse(raw);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const input = parsed.data;
    return runWrapped(ctx, input.groupId, async () => {
      if (!ctx.identity.supportsMaskHistory) throw new Error('UNSUPPORTED_OPERATION');
      if ((input.history || input.originalId !== undefined) && !ctx.identity.supportsPersonalMentionHistory) {
        throw new Error('UNSUPPORTED_OPERATION');
      }
      const { read, write } = makeRequester(ctx, input.groupId);
      if (input.originalId !== undefined) {
        const message = await read<Message>(`/conversations/${input.groupId}/messages/${input.originalId}`);
        return {
          mentions: [] as ChatMaskMention[],
          hasMore: false,
          original: {
            messageId: message.id,
            authorName: message.author.name,
            text: message.deleted ? '' : bodyText(message),
            deleted: message.deleted,
          },
        };
      }
      if (input.readIds !== undefined) {
        const opId = chatOperationId.parse(input.operationId);
        await runOnce(
          ctx,
          input.groupId,
          opId,
          'cloud-mentions-read',
          [input.groupId, input.readIds, ctx.document, ctx.revision],
          'read',
          async () => {
            await write(`/conversations/${input.groupId}/mentions/read`, 'POST', {
              operationId: opId,
              messageIds: input.readIds,
            });
            if (ctx.canFinalize()) ports.onChanged?.(input.groupId);
            return true;
          },
        );
      }
      const scope = ctx.identity.supportsPersonalMentionHistory
        ? `&scope=${input.history ? 'personal-history' : 'personal-unread'}` : '';
      const page = await read<{
        messages: Array<Message & { reply?: { content: Message['content']; maskAttribution: NonNullable<Message['maskAttribution']> } | null }>;
        hasMore: boolean;
      }>(`/conversations/${input.groupId}/mentions?limit=100${scope}${input.before ? `&before=${input.before}` : ''}`);
      const list: ChatMaskMention[] = page.messages.map(message => ({
        messageId: message.id,
        sequence: message.seq,
        ...(message.threadRootId ? { threadRootId: message.threadRootId } : {}),
        authorName: message.author.name,
        text: bodyText(message),
        ...(message.reply ? {
          reply: {
            companion: message.reply.maskAttribution.companion,
            text: message.reply.content.map(block => block.text ?? block.fallback ?? block.caption ?? '').join('\n'),
          },
        } : {}),
      }));
      return { mentions: list, hasMore: page.hasMore };
    });
  }

  async function react(ctx: CloudChatCallContext, raw: unknown) {
    const parsed = reactInputSchema.safeParse(raw);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const input = parsed.data;
    return runWrapped(ctx, input.groupId, async () => {
      const { read, write } = makeRequester(ctx, input.groupId);
      const snapshot = ctx.snapshot ?? await readChatSnapshot(route => read(route), input.groupId);
      if (!isGroupRoom(snapshot.room)) throw new Error('NOT_A_GROUP');
      await write(`/conversations/${input.groupId}/messages/${input.messageId}/reactions`, 'POST', {
        operationId: randomUUID(),
        emoji: input.emoji,
        present: input.present,
      });
      if (ctx.canFinalize()) ports.onChanged?.(input.groupId);
      return {};
    });
  }

  async function createInvite(ctx: CloudChatCallContext, raw: unknown) {
    const parsed = createInviteInputSchema.safeParse(raw);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const input = parsed.data;
    return runWrapped(ctx, input.groupId, async () => {
      const { read, write } = makeRequester(ctx, input.groupId);
      const snapshot = ctx.snapshot ?? await readChatSnapshot(route => read(route), input.groupId);
      if (!isGroupRoom(snapshot.room)) throw new Error('NOT_A_GROUP');
      const address = chatGroupPublicAddress(snapshot.room, ctx.identity.capabilities.supportsPublicAddress);
      if (address) {
        return {
          link: `${ports.shares.chatInviteShareBase()}/g/${address}`,
          expiresAt: null,
          reusable: true,
          publicAddress: true,
        };
      }
      const actor = chatGroupInvitationActor(
        snapshot.members,
        ctx.identity.self,
        ctx.identity.capabilities.supportsMemberInvites && snapshot.room.allow_member_invites === true,
      );
      if (!actor) throw new Error('ROLE_REQUIRED');
      ports.shares.chatInviteShareBase();
      const digestInput = [input.groupId, ctx.document, ctx.revision];
      const invite = await runOnce(
        ctx,
        input.groupId,
        input.clientId,
        'cloud-create-invite',
        digestInput,
        'issue',
        async () => inviteResponse(
          z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ...inviteFields }).refine(validInvite),
          await write(`/conversations/${input.groupId}/invite-links`, 'POST', { operationId: input.clientId }, actor),
        ),
      );
      const link = await runOnce(
        ctx,
        input.groupId,
        input.clientId,
        'cloud-create-invite',
        digestInput,
        'share',
        () => ports.shares.createChatInviteShare(input.groupId, invite.token, actor, {
          assertWritable: () => ctx.authority.assertWritable(input.groupId),
          assertDeliveryCurrent: () => ctx.authority.assertDeliveryCurrent(input.groupId),
          signal: ctx.signal,
        }),
      );
      return {
        link,
        expiresAt: invite.expiresAt,
        ...(invite.reusable !== undefined ? { reusable: invite.reusable } : {}),
      };
    });
  }

  async function revokeInvite(ctx: CloudChatCallContext, raw: unknown) {
    const parsed = revokeInviteInputSchema.safeParse(raw);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const input = parsed.data;
    return runWrapped(ctx, input.groupId, async () => {
      if (parseGroupPublicAddress(input.link)) throw new Error('INVALID_INPUT');
      const { read, write } = makeRequester(ctx, input.groupId);
      const token = await resolveInviteToken(ctx, input.link, input.groupId);
      const snapshot = ctx.snapshot ?? await readChatSnapshot(route => read(route), input.groupId);
      if (!isGroupRoom(snapshot.room)) throw new Error('NOT_A_GROUP');
      const actor = chatGroupInvitationActor(
        snapshot.members,
        ctx.identity.self,
        ctx.identity.capabilities.supportsMemberInvites && snapshot.room.allow_member_invites === true,
      );
      if (!actor) throw new Error('ROLE_REQUIRED');
      const revoked = await runOnce(
        ctx,
        input.groupId,
        input.clientId,
        'cloud-revoke-invite',
        [input.groupId, input.link, ctx.document, ctx.revision],
        'revoke',
        async () => {
          try {
            return inviteResponse(
              z.object({ revoked: z.literal(true) }),
              await write(`/conversations/${input.groupId}/invite-links/revoke`, 'POST', {
                token,
                operationId: input.clientId,
              }, actor),
            );
          } catch (error) {
            if (error instanceof ChatResponseError && error.status === 404
              && ['REQUEST_FAILED', 'NOT_FOUND'].includes(error.message)) {
              throw new Error('INVITE_REVOKE_UNSUPPORTED');
            }
            throw error;
          }
        },
      );
      const shareId = parseChatInvitationShareId(input.link);
      if (shareId && ctx.canFinalize()) {
        await ports.shares.notifyChatInviteRevoked(shareId, {
          assertWritable: () => ctx.authority.assertWritable(input.groupId),
          assertDeliveryCurrent: () => ctx.authority.assertDeliveryCurrent(input.groupId),
          signal: ctx.signal,
        });
      }
      return revoked;
    });
  }

  async function acceptInvite(ctx: CloudChatCallContext, raw: unknown) {
    const parsed = acceptInviteInputSchema.safeParse(raw);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const input = parsed.data;
    return runWrapped(ctx, undefined, async () => {
      const { write } = makeRequester(ctx, undefined);
      const address = parseGroupPublicAddress(input.link);
      const token = address ? null : await resolveInviteToken(ctx, input.link, undefined);
      const room = await runOnce(
        ctx,
        undefined,
        input.clientId,
        'cloud-accept-invite',
        [input.link, ctx.document],
        'accept',
        async () => {
          const accepted = address
            ? await write<{ groupId: string }>('/public-addresses/join', 'POST', { address, operationId: input.clientId })
            : await write<{ groupId: string }>('/invite-links/accept', 'POST', { token: token!, operationId: input.clientId });
          const groupId = chatId.parse(accepted?.groupId);
          if (ctx.canFinalize()) {
            ports.onSubscribeRoom?.(groupId);
            ports.onChanged?.(groupId);
          }
          return { groupId };
        },
      );
      return room;
    });
  }

  async function manage(ctx: CloudChatCallContext, raw: unknown) {
    const decoded = decodeWireAvatarAction(raw);
    const parsed = z.object({ groupId: chatId, action: groupActionInput }).safeParse(decoded);
    if (!parsed.success) return formatChatResultError(parsed.error);
    const { groupId, action } = parsed.data;
    return runWrapped(ctx, groupId, async () => {
      const { read, write, chatApi } = makeRequester(ctx, groupId);
      const personalList = ports.personalList();
      const caps = ctx.identity.capabilities;
      let latestSnapshot = ctx.snapshot;
      const loadSnapshot = async (allowDirect = false): Promise<Snapshot> => {
        if (latestSnapshot && latestSnapshot.room.id === groupId
          && (allowDirect ? latestSnapshot.room.kind === 'direct' : isGroupRoom(latestSnapshot.room))) {
          return latestSnapshot;
        }
        const value = await readChatSnapshot(route => read(route), groupId);
        if (allowDirect ? value.room.kind !== 'direct' : !isGroupRoom(value.room)) {
          throw new Error('NOT_A_GROUP');
        }
        latestSnapshot = value;
        return value;
      };

      if (action.type === 'retryAttachment') {
        if (personalList.hidden(groupId)) throw new Error('CONVERSATION_NOT_FOUND');
        if (!ports.retryAttachment) throw new Error('CHAT_UNAVAILABLE');
        const next = await ports.retryAttachment(groupId, action.mediaId, action.name ?? '', () => {
          ctx.signal.throwIfAborted();
          ctx.authority.assertWritable(groupId);
        });
        if (next && ctx.canFinalize()) ports.onAttachmentsChanged?.(groupId, { [next.id]: next });
        return {};
      }
      if (action.type === 'assistantDevice') {
        await write(`/conversations/${groupId}/assistant-device`, 'POST', {
          operationId: randomUUID(),
          deviceId: action.deviceId,
        });
        if (ctx.canFinalize()) ports.onChanged?.(groupId);
        return {};
      }
      if (action.type === 'cancelAssistantDeviceWait') {
        if (!ctx.identity.boundAssistantDevice) throw new Error('CHAT_UNAVAILABLE');
        const [snapshot, executions] = await Promise.all([
          loadSnapshot(),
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
        await write(
          `/conversations/${groupId}/executions/${execution.id}/control${epoch === undefined ? '' : `?runEpoch=${epoch}`}`,
          'POST',
          { operationId: randomUUID(), action: 'stop' },
        );
        if (ctx.canFinalize()) ports.onChanged?.(groupId);
        return {};
      }
      if (action.type === 'avatar') {
        if (!caps.supportsMemberAvatar) throw new Error('CHAT_UNAVAILABLE');
        const snapshot = await loadSnapshot();
        const member = snapshot.members.find(candidate => candidate.id === action.actorId && candidate.state === 'joined');
        if (!member || (member.id !== ctx.identity.self && member.ownerActorId !== ctx.identity.self)) {
          throw new Error('ACTOR_NOT_OWNED');
        }
        if (action.avatar.type === 'keep') return {};
        const avatar = action.avatar.type === 'set' ? await validateAndUploadAvatar(ctx, groupId, action.avatar) : null;
        await write(`/conversations/${groupId}/nickname`, 'POST', {
          operationId: randomUUID(),
          actorId: action.actorId,
          avatar,
        });
        if (ctx.canFinalize()) ports.onChanged?.(groupId);
        return {};
      }
      if (action.type === 'hide') {
        if (!caps.supportsListRemoval) throw new Error('LIFECYCLE_UNAVAILABLE');
        await personalList.setHidden(chatApi, groupId, true, randomUUID());
        if (ctx.canFinalize()) ports.onChanged?.(groupId);
        const listState = personalList.get(groupId);
        return listState ? { listState } : {};
      }

      const management = createChatGroupManagement({
        request: chatApi,
        snapshot: () => loadSnapshot(action.type === 'read' && action.conversationKind === 'direct'),
        recentSnapshot: () => loadSnapshot(action.type === 'read' && action.conversationKind === 'direct'),
        cachedSnapshot: () => undefined,
        selfId: () => ctx.identity.self,
        selfDeviceId: () => ctx.identity.selfDeviceId,
        assistantActorId: () => ctx.identity.assistant,
        actors: () => ctx.identity.actors,
        localStatus: () => undefined,
        capabilities: () => ({ ...caps, groupAssistant: ctx.identity.assistant !== null }),
        async writeReadState(roomId, body) {
          const reply = await write(`/conversations/${roomId}/read`, 'POST', body);
          if (ctx.canFinalize()) ports.onChanged?.(roomId);
          return reply;
        },
      });

      if (action.type === 'groupAvatar') {
        if (!caps.supportsGroupAvatar) throw new Error('CHAT_UNAVAILABLE');
        const avatar = action.avatar.type === 'set' ? await validateAndUploadAvatar(ctx, groupId, action.avatar) : null;
        await management.setGroupAvatar(groupId, avatar);
        if (ctx.canFinalize()) ports.onChanged?.(groupId);
        return {};
      }

      const managed = await management.manage(groupId, action);
      if (action.type === 'read' || action.type === 'notifications') return {};
      if (action.type === 'dissolve') {
        let mergedHidden = false;
        if (managed && typeof managed === 'object' && 'listState' in managed
          && (managed as { listState?: unknown }).listState) {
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
    });
  }

  return {
    ownedBots,
    mask,
    mentions,
    react,
    createInvite,
    revokeInvite,
    acceptInvite,
    manage,
  };
}
