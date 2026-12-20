import type {
  ChatJoinRequestItem, ChatJoinRequestPage, ChatMaskIdentity, ChatMaskMention, ChatMaskOriginal,
  ChatMaskSettings, ChatMaskState, ChatServerApi,
} from '@cindy/maker-shared/botGroupChat';
import { CLOUD_CLIENT_CHANNELS } from '../../../desktop/src/shared/cloudSettingsChannels.js';
import { CLOUD_LOGIN_WINDOW, type CloudLoginWindowState } from '../../../desktop/src/shared/cloudLoginWindow.js';
import type { CloudUpgradeOperation } from '../../../desktop/src/shared/cloudInstanceControl.js';
import type { CloudInstanceLoginView } from '../../../desktop/src/shared/cloudInstanceLogin.js';
import type { CloudClientOpen } from '../../../desktop/src/shared/cloudSettingsClient.js';
import { cloudSettingsSessionChannels } from '../agent/presweep/cloudSettingsSessionOwner.js';
import {
  cloudLoginHostChannels,
  type CloudLoginHostOpenResult,
  type CloudLoginHostStepResult,
  type CloudLoginTarget,
} from '../agent/wave4/cloudLoginHostCore.js';
import { CLOUD_CHAT_ROOM_CHANNELS, type CloudChatRoomChannel } from '../agent/wave4/cloudChatRoomsCore.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

const wave4CloudWindowChannels = Object.freeze([
  ...cloudLoginHostChannels,
  ...cloudSettingsSessionChannels,
] as const);

type Wave4CloudWindowChannel = typeof wave4CloudWindowChannels[number];
type Success<K extends keyof ChatServerApi> = ResultFields<Extract<Awaited<ReturnType<NonNullable<ChatServerApi[K]>>>, { ok: true }>>;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureCloudSettingsOperation: (request: HostIpcHandlerContext, channel: Wave4CloudWindowChannel) =>
      (args: readonly unknown[]) => Promise<unknown>;
    readonly captureCloudChatRoomOperation: (request: HostIpcHandlerContext, channel: CloudChatRoomChannel) =>
      (payload: unknown) => Promise<unknown>;
  }
}

const opened = {
  runtimeId: 'required', domains: 'required', readBatch: 'optional', managementV1: 'optional', resultWait: 'optional',
  resourceCpuCores: 'optional', handle: 'required', instanceId: 'required', deviceId: 'required', ownerGeneration: 'required',
} as const satisfies ResultFields<CloudClientOpen>;

const upgradeOperation = {
  operationId: 'required', phase: 'required', active: 'required', updatedAtMs: 'required',
} as const satisfies ResultFields<CloudUpgradeOperation>;

const loginTarget = {
  deviceId: 'required', name: 'required', ordinal: 'required',
} as const satisfies ResultFields<CloudLoginTarget>;

const loginOpen = {
  generation: 'required', target: 'required', reused: 'required',
} as const satisfies ResultFields<CloudLoginHostOpenResult>;

const loginWindowState = {
  generation: 'required', target: 'required',
} as const satisfies ResultFields<CloudLoginWindowState>;

const loginView = {
  handle: 'required', state: 'required', complete: 'required',
  captchaChallengeUrl: 'optional', errorCode: 'optional', retryAt: 'optional',
} as const satisfies ResultFields<CloudInstanceLoginView>;

const loginStep = {
  view: 'required', completed: 'required', openExternalUrl: 'optional',
} as const satisfies ResultFields<CloudLoginHostStepResult>;

const chatFailure = {
  ok: 'required', errorCode: 'required', retryAt: 'optional', retryAfterMs: 'optional', slowmodeScope: 'optional', message: 'optional',
} as const;

const maskIdentity = {
  id: 'required', name: 'required', avatarUrl: 'required',
} as const satisfies ResultFields<ChatMaskIdentity>;

const maskSettings = {
  access: 'optional', companionId: 'required', enabled: 'required', trigger: 'required', start: 'required',
  end: 'required', timeZone: 'required', resumeMinutes: 'required', collectTodos: 'required', digest: 'required',
} as const satisfies ResultFields<ChatMaskSettings>;

const maskState = {
  homeDeviceId: 'optional', defaultCompanionId: 'optional', toolAccessSupported: 'optional', settings: 'required',
  revision: 'required', status: 'required', manualRunning: 'required', self: 'required', companions: 'required',
  digestStatus: 'optional',
} as const satisfies ResultFields<ChatMaskState>;

const maskMention = {
  messageId: 'required', sequence: 'required', threadRootId: 'optional', authorName: 'required', text: 'required',
  reply: 'optional',
} as const satisfies ResultFields<ChatMaskMention>;

const joinRequestItem = {
  id: 'required', groupId: 'required', status: 'required', actorId: 'required', displayName: 'required',
  avatarUrl: 'optional', orgName: 'optional', department: 'optional', external: 'optional',
  sourceKind: 'required', inviterName: 'optional', note: 'optional', createdAt: 'required', expiresAt: 'optional',
} as const satisfies ResultFields<ChatJoinRequestItem>;

const joinRequestPage = {
  requests: 'required', hasMore: 'required', nextBefore: 'required',
} as const satisfies ResultFields<ChatJoinRequestPage>;

const maskOriginal = {
  messageId: 'required', authorName: 'required', text: 'required', deleted: 'required',
} as const satisfies ResultFields<ChatMaskOriginal>;

export const wave4CloudWindowsAssembly = {
  family: 'wave4-cloud-windows',
  ports: {
    captureCloudSettingsOperation: 'lazy',
    captureCloudChatRoomOperation: 'lazy',
  },
  resultFields: {
    [CLOUD_LOGIN_WINDOW.open]: { result: loginOpen, 'result.target': loginTarget },
    [CLOUD_LOGIN_WINDOW.ready]: { result: loginWindowState, 'result.target': loginTarget },
    [CLOUD_LOGIN_WINDOW.start]: { result: loginView },
    [CLOUD_LOGIN_WINDOW.dispatch]: { result: loginStep, 'result.view': loginView },
    [CLOUD_LOGIN_WINDOW.poll]: { result: loginStep, 'result.view': loginView },
    [CLOUD_CLIENT_CHANNELS.open]: { result: opened },
    [CLOUD_CLIENT_CHANNELS.instanceUpgrade]: { result: upgradeOperation },
    'maker:chat-server:acceptInvite': {
      'result|0': {
        ok: 'required', groupId: 'required', status: 'optional', requestId: 'optional', expiresAt: 'optional',
      } satisfies Success<'acceptInvite'>,
      'result|1': chatFailure,
    },
    'maker:chat-server:createInvite': {
      'result|0': {
        ok: 'required', link: 'required', expiresAt: 'required', reusable: 'optional', publicAddress: 'optional',
      } satisfies Success<'createInvite'>,
      'result|1': chatFailure,
    },
    'maker:chat-server:manage': {
      'result|0': {
        ok: 'required', listState: 'optional', joinRequests: 'optional', decidedBy: 'optional', finalStatus: 'optional',
      } satisfies Success<'manage'>,
      'result|0.listState': { conversationId: 'required', hidden: 'required', revision: 'required' },
      'result|0.joinRequests': joinRequestPage,
      'result|0.joinRequests.requests[]': joinRequestItem,
      'result|1': chatFailure,
    },
    'maker:chat-server:mask': {
      'result|0': { ok: 'required', state: 'required' } satisfies Success<'mask'>,
      'result|0.state': maskState,
      'result|0.state.settings': maskSettings,
      'result|0.state.self': maskIdentity,
      'result|0.state.companions[]': maskIdentity,
      'result|1': chatFailure,
    },
    'maker:chat-server:mentions': {
      'result|0': { ok: 'required', mentions: 'required', hasMore: 'required', original: 'optional' } satisfies Success<'mentions'>,
      'result|0.mentions[]': maskMention,
      'result|0.mentions[].reply': { companion: 'required', text: 'required' },
      'result|0.mentions[].reply.companion': maskIdentity,
      'result|0.original': maskOriginal,
      'result|1': chatFailure,
    },
    'maker:chat-server:ownedBots': {
      'result|0': { ok: 'required', bots: 'required' } satisfies Success<'ownedBots'>,
      'result|0.bots[]': {
        actorId: 'required', botId: 'optional', name: 'required', avatar: 'optional', homeDeviceId: 'optional',
      },
      'result|1': chatFailure,
    },
    'maker:chat-server:react': {
      'result|0': { ok: 'required' } satisfies Success<'react'>,
      'result|1': chatFailure,
    },
    'maker:chat-server:revokeInvite': {
      'result|0': { ok: 'required', revoked: 'required' } satisfies Success<'revokeInvite'>,
      'result|1': chatFailure,
    },
    'maker:chat-server:status': {
      result: { enabled: 'required', connected: 'required', personalMask: 'optional' } satisfies ResultFields<Awaited<ReturnType<ChatServerApi['status']>>>,
    },
  },
  bind(ctx) {
    const settingsEntries = wave4CloudWindowChannels.map(channel => [channel,
      ((args, request) => ctx.captureCloudSettingsOperation(request, channel)(args)) satisfies HostIpcBinding]);
    const roomEntries = CLOUD_CHAT_ROOM_CHANNELS.map(channel => [channel,
      (([input], request) => ctx.captureCloudChatRoomOperation(request, channel)(input)) satisfies HostIpcBinding]);
    return Object.fromEntries([...settingsEntries, ...roomEntries]);
  },
} satisfies HostFamilyAssembly;
