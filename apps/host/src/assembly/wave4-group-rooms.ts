import type {
  BotGroupCreateResult, BotGroupFailure, BotGroupMutationResult, ChatServerApi,
} from '@cindy/maker-shared/botGroupChat';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { ChatReadDeferred } from '../agent/wave4/chatServerReadsRuntime.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

type Success<K extends keyof ChatServerApi> = ResultFields<Extract<Awaited<ReturnType<NonNullable<ChatServerApi[K]>>>, { ok: true }>>;
const failure = {
  ok: 'required', errorCode: 'required', retryAt: 'optional', retryAfterMs: 'optional', slowmodeScope: 'optional', message: 'optional',
} as const;
const groupFailure = {
  ok: 'required', errorCode: 'required', message: 'required', retryAt: 'optional', retryAfterMs: 'optional', slowmodeScope: 'optional',
} as const satisfies ResultFields<BotGroupFailure>;
const planResult = {
  'result|0': { ok: 'required' },
  'result|1': groupFailure,
} as const;
const groupMutation = {
  'result|0': { ok: 'required', folderRepository: 'optional' } satisfies ResultFields<Extract<BotGroupMutationResult, { ok: true }>>,
  'result|0.folderRepository': { repo: 'required', filled: 'required' },
  'result|1': groupFailure,
} as const;
const fields = {
  'maker:bot-group:continue': groupMutation,
  'maker:bot-group:create': {
    'result|0': { ok: 'required', groupId: 'required' } satisfies ResultFields<Extract<BotGroupCreateResult, { ok: true }>>,
    'result|1': groupFailure,
  },
  'maker:bot-group:delete': groupMutation,
  'maker:bot-group:get': {
    'result|0': { ok: 'required', group: 'required' }, 'result|1': failure,
  },
  'maker:bot-group:plan-continue': planResult,
  'maker:bot-group:plan-dismiss': planResult,
  'maker:bot-group:plan-edit': planResult,
  'maker:bot-group:plan-retry': planResult,
  'maker:bot-group:plan-start': planResult,
  'maker:bot-group:set-members': groupMutation,
  'maker:bot-group:stop': groupMutation,
  'maker:bot-group:update': groupMutation,
  'maker:chat-server:followThread': {
    'result|0': { ok: 'required', following: 'required' } satisfies Success<'followThread'>, 'result|1': failure,
  },
  'maker:chat-server:listThreads': {
    'result|0': { ok: 'required', threads: 'required', hasMore: 'required', nextBefore: 'required' } satisfies Success<'listThreads'>,
    'result|1': failure,
  },
  'maker:chat-server:previewInvite': {
    'result|0': { ok: 'required', groupId: 'required', name: 'required', expiresAt: 'required', joined: 'required',
      inviterName: 'optional', reusable: 'optional', publicAddress: 'optional',
      joinScope: 'optional', joinVerification: 'optional', requiresApproval: 'optional',
      orgName: 'optional', externalNotice: 'optional', pendingRequest: 'optional' } satisfies Success<'previewInvite'>,
    'result|0.pendingRequest': { id: 'required', status: 'required', note: 'optional', createdAt: 'required', expiresAt: 'required' },
    'result|1': failure,
  },
  'maker:chat-server:reactors': {
    'result|0': { ok: 'required', reactors: 'required' } satisfies Success<'reactors'>,
    'result|0.reactors[]': { actorId: 'required', name: 'required', isSelf: 'required', formerMember: 'required' },
    'result|1': failure,
  },
  'maker:chat-server:reactors-page': {
    'result|0': { ok: 'required', reactors: 'required' } satisfies Success<'reactorsPage'>,
    'result|0.reactors[]': { actorId: 'required', name: 'required', isSelf: 'required', formerMember: 'required' },
    'result|1': failure,
  },
  'maker:chat-server:readers': {
    'result|0': { ok: 'required', readers: 'required' } satisfies Success<'readers'>,
    'result|0.readers': { messageId: 'required', eligibleCount: 'required', readCount: 'required', listed: 'required', readers: 'required', relevant: 'optional' },
    'result|0.readers.readers[]': { actorId: 'required', name: 'required', readAt: 'required', formerMember: 'required' },
    'result|0.readers.relevant': { readers: 'required', unread: 'required', truncated: 'optional' },
    'result|0.readers.relevant.readers[]': { actorId: 'required', name: 'required', readAt: 'required', formerMember: 'required' },
    'result|0.readers.relevant.unread[]': { actorId: 'required', name: 'required', readAt: 'required', formerMember: 'required' },
    'result|1': failure,
  },
  'maker:chat-server:reply': {
    'result|0': { ok: 'required', messageId: 'required' } satisfies Success<'reply'>, 'result|1': failure,
  },
  'maker:chat-server:reply:v2': {
    'result|0': { ok: 'required', messageId: 'required' } satisfies Success<'reply'>, 'result|1': failure,
  },
  'maker:chat-server:shareToMain': {
    'result|0': { ok: 'required', messageId: 'required', alreadyShared: 'required' } satisfies Success<'shareToMain'>, 'result|1': failure,
  },
  'maker:chat-server:thread': {
    'result|0': { ok: 'required', root: 'required', replies: 'required', hasMore: 'required', pageOldestSequence: 'optional',
      pageNewestSequence: 'optional', historyRevision: 'optional', messageUpdates: 'optional', executionFailures: 'optional',
      readBefore: 'optional', following: 'optional' } satisfies Success<'thread'>,
    'result|1': failure,
  },
} as const;
type Channel = keyof typeof fields;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureGroupRoom: (request: HostIpcHandlerContext, channel: Channel) =>
      ((payload: unknown) => Promise<unknown>) | null | undefined;
  }
}

export const wave4GroupRoomsFamily = {
  family: 'wave4-group-rooms',
  ports: { captureGroupRoom: 'lazy' },
  resultFields: fields,
  bind(ctx) {
    const bind = (channel: Channel): HostIpcBinding => async (args, request) => {
      const operation = ctx.captureGroupRoom(request, channel);
      if (!operation) throwIpcError('PERMISSION_DENIED', 'Original group document required');
      const input = channel === 'maker:bot-group:get'
        ? { groupId: args[0], ...(args[1] === undefined ? {} : { options: args[1] }) }
        : channel === 'maker:bot-group:stop' && args.length > 1 ? args : args[0];
      try { return await operation(input); }
      catch (error) {
        if (error instanceof ChatReadDeferred) return { ok: false, errorCode: 'RATE_LIMITED', retryAt: error.retryAt };
        throw error;
      }
    };
    return Object.fromEntries((Object.keys(fields) as Channel[]).map(channel => [channel, bind(channel)]));
  },
} satisfies HostFamilyAssembly;
