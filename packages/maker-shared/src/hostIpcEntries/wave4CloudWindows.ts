import { BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS, BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS, BOT_GROUP_TOPIC_TITLE_MAX_CHARS } from '../botGroupChat.js';
import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';
import { PROFILE_AVATAR_BASE64_LIMIT } from './profile.js';

const native = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection' } as const;
const write = { ...native, access: 'write' } as const;
const acceptedWrite = { ...write, awaitsAcceptedWork: true } as const;
const mixedWrite = { ...write, awaitsAcceptedWork: 'write' } as const;
const read = { ...native, access: 'read' } as const;
const slow = { timeoutMs: 60_000 } as const;
const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const integer = { type: 'number', integer: true } as const;
const uuid = { ...text, nonBlank: true, maxLength: 36 } as const;
const docId = { ...text, nonBlank: true, maxLength: 64 } as const;
const opId = { ...text, nonBlank: true, maxLength: 160 } as const;
const device = { ...text, nonBlank: true, maxLength: 160 } as const;
const int = { type: 'number', integer: true } as const;
const json = { type: 'json' } as const;
const none = { type: 'void' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true }) as const;
const handle = object({ handle: uuid });
const results = { type: 'array', maxItems: 32, items: json } as const;
const loginTarget = { type: 'object', properties: {
  deviceId: device,
  name: { ...text, maxLength: 512, nullable: true },
  ordinal: { ...int, nullable: true },
} } as const;
const loginOpen = { type: 'object', properties: {
  generation: int,
  target: loginTarget,
  reused: { type: 'boolean' },
} } as const;
const loginWindowState = { type: 'object', properties: {
  generation: int,
  target: { ...loginTarget, nullable: true },
} } as const;
const loginView = { type: 'object', properties: {
  handle: uuid,
  state: json,
  complete: { type: 'boolean' },
  captchaChallengeUrl: { ...text, maxLength: 8192, optional: true },
  errorCode: { ...text, maxLength: 128, optional: true },
  retryAt: { type: 'number', optional: true },
} } as const;
const loginStep = { type: 'object', properties: {
  view: loginView,
  completed: { type: 'boolean' },
  openExternalUrl: { ...text, maxLength: 8192, optional: true },
} } as const;
const opened = object({
  runtimeId: text, domains: { type: 'array', maxItems: 64, items: text },
  readBatch: { type: 'boolean', literal: true, optional: true }, managementV1: { type: 'boolean', literal: true, optional: true },
  resultWait: { type: 'boolean', literal: true, optional: true }, resourceCpuCores: { type: 'number', integer: true, optional: true },
  handle: text, instanceId: text, deviceId: text, ownerGeneration: integer,
});

const slowmodeFailure = {
  retryAt: optional(number),
  retryAfterMs: optional(number),
  slowmodeScope: optional({ ...text, enum: ['message', 'topic_post'] }),
} as const;
const chatResult = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({
  type: 'oneOf',
  variants: [
    object({ ok: { ...flag, literal: true }, ...properties }),
    object({ ok: { ...flag, literal: false }, errorCode: text, ...slowmodeFailure, message: optional(text) }),
  ],
});

const avatarWireSet = object({
  type: { ...text, enum: ['set'] },
  data: { ...text, maxLength: PROFILE_AVATAR_BASE64_LIMIT },
  mimeType: { ...text, maxLength: 64 },
});

const manageAction: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ type: { ...text, enum: ['read'] }, messageId: uuid, readSeq: optional({ ...text, maxLength: 30 }),
      conversationKind: optional({ ...text, enum: ['direct'] }), failureReadAt: optional(integer) }),
    object({ type: { ...text, enum: ['assistantDevice'] }, deviceId: { ...text, nonBlank: true, maxLength: 200 } }),
    object({ type: { ...text, enum: ['cancelAssistantDeviceWait'] }, executionId: uuid }),
    object({ type: { ...text, enum: ['notifications'] }, mode: { ...text, enum: ['all', 'mentions', 'none'] } }),
    object({
      type: { ...text, enum: ['update'] },
      name: { ...text, maxLength: 80 }, topic: { ...text, maxLength: 250 }, description: { ...text, maxLength: 2000 },
      expectedRevision: integer,
      responseMode: optional({ ...text, enum: ['all', 'mentioned'] }),
      speakingMode: optional({ ...text, enum: ['auto', 'sequential'] }),
      allowMentionAllBots: optional(flag), allowMemberMentionAll: optional(flag),
      allowMemberInvites: optional(flag), botReplyInThread: optional(flag), assistant: optional(flag),
      chatMode: optional({ ...text, enum: ['standard', 'topic'] }),
      topicPostPermission: optional({ ...text, enum: ['all', 'managers'] }),
      slowmodeSeconds: optional(integer), topicPostSlowmodeSeconds: optional(integer),
      joinScope: optional({ ...text, enum: ['any', 'org_only'] }),
      joinVerification: optional({ ...text, enum: ['open', 'external_approval', 'approval_required', 'closed'] }),
      memberInvitePermission: optional({ ...text, enum: ['managers_only', 'org_members', 'all_members'] }),
      botInvitePermission: optional({ ...text, enum: ['managers_only', 'org_members', 'all_members'] }),
      disablePublicAddress: optional(flag),
    }),
    object({ type: { ...text, enum: ['deleteMessage'] }, messageId: uuid }),
    object({ type: { ...text, enum: ['lockTopic'] }, messageId: uuid, locked: flag }),
    object({ type: { ...text, enum: ['renameTopic'] }, messageId: uuid, title: { ...text, maxLength: BOT_GROUP_TOPIC_TITLE_MAX_CHARS } }),
    object({
      type: { ...text, enum: ['listJoinRequests'] },
      status: optional({ ...text, enum: ['pending'] }),
      before: optional({ ...text, maxLength: 64 }),
      limit: optional(integer),
    }),
    object({ type: { ...text, enum: ['withdrawJoinRequest'] } }),
    object({
      type: { ...text, enum: ['decideJoinRequest'] },
      requestId: uuid,
      decision: { ...text, enum: ['approve', 'reject', 'reject_and_ban'] },
      reason: optional({ ...text, maxLength: BOT_GROUP_JOIN_REQUEST_REASON_MAX_CHARS }),
    }),
    object({
      type: { ...text, enum: ['avatar'] }, actorId: uuid,
      avatar: { type: 'oneOf', variants: [object({ type: { ...text, enum: ['keep', 'reset'] } }), avatarWireSet] },
    }),
    object({
      type: { ...text, enum: ['groupAvatar'] },
      avatar: { type: 'oneOf', variants: [object({ type: { ...text, enum: ['reset'] } }), avatarWireSet] },
    }),
    object({ type: { ...text, enum: ['nickname'] }, actorId: uuid, nickname: { ...text, nullable: true, maxLength: 80 } }),
    object({
      type: { ...text, enum: ['member'] }, actorId: uuid,
      action: { ...text, enum: ['invite', 'leave', 'remove', 'ban', 'unban', 'role'] },
      role: optional({ ...text, enum: ['admin', 'member'] }),
      transferToActorId: optional(uuid),
    }),
    object({ type: { ...text, enum: ['transfer'] }, actorId: uuid }),
    object({ type: { ...text, enum: ['botAccess'] }, actorId: uuid,
      access: { ...text, enum: ['none', 'chat', 'tools'] }, expectedRevision: integer }),
    object({ type: { ...text, enum: ['hide'] } }),
    object({ type: { ...text, enum: ['dissolve'] }, expectedRevision: integer }),
    object({ type: { ...text, enum: ['archive'] }, archived: flag, expectedRevision: integer }),
    object({ type: { ...text, enum: ['retryAttachment'] }, mediaId: uuid, name: optional({ ...text, maxLength: 500 }) }),
  ],
};

const maskSettingsInput = object({
  access: optional({ ...text, enum: ['chat', 'tools'] }),
  companionId: { ...uuid, nullable: true },
  enabled: flag,
  trigger: { ...text, enum: ['scheduled', 'manual', 'always'] },
  start: { ...text, maxLength: 5 },
  end: { ...text, maxLength: 5 },
  timeZone: { ...text, nonBlank: true, maxLength: 100 },
  resumeMinutes: integer,
  collectTodos: flag,
  digest: { ...text, enum: ['daily', 'manual'] },
});

const maskSettingsResult = object({
  access: optional({ ...text, enum: ['chat', 'tools'] }),
  companionId: { ...text, nullable: true },
  enabled: flag,
  trigger: { ...text, enum: ['scheduled', 'manual', 'always'] },
  start: text,
  end: text,
  timeZone: text,
  resumeMinutes: integer,
  collectTodos: flag,
  digest: { ...text, enum: ['daily', 'manual'] },
});

const maskAction: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    object({ type: { ...text, enum: ['save'] }, expectedRevision: integer, settings: maskSettingsInput }),
    object({ type: { ...text, enum: ['participate', 'resume', 'stop', 'digest'] } }),
  ],
};

const joinRequestItem = object({
  id: text,
  groupId: text,
  status: { ...text, enum: ['pending', 'approved', 'rejected', 'withdrawn', 'expired'] },
  actorId: text,
  displayName: text,
  avatarUrl: optional({ ...text, nullable: true }),
  orgName: optional({ ...text, nullable: true }),
  department: optional({ ...text, nullable: true }),
  external: optional(flag),
  sourceKind: { ...text, enum: ['invite_link', 'public_address'] },
  inviterName: optional({ ...text, nullable: true }),
  note: optional({ ...text, nullable: true }),
  createdAt: text,
  expiresAt: optional({ ...text, nullable: true }),
});
const joinRequestPage = object({
  requests: array(joinRequestItem),
  hasMore: flag,
  nextBefore: { ...text, nullable: true },
});

const maskIdentity = object({ id: text, name: text, avatarUrl: { ...text, nullable: true } });
const maskState = object({
  homeDeviceId: optional({ ...text, nullable: true }),
  defaultCompanionId: optional({ ...text, nullable: true }),
  toolAccessSupported: optional(flag),
  settings: maskSettingsResult,
  revision: integer,
  status: { ...text, enum: ['unbound', 'off', 'offline', 'paused', 'waiting', 'enabled'] },
  manualRunning: flag,
  self: maskIdentity,
  companions: array(maskIdentity),
  digestStatus: optional({ ...text, enum: ['idle', 'queued', 'running', 'done', 'failed', 'cancelled', 'empty'] }),
});

const maskMention = object({
  messageId: text, sequence: text, threadRootId: optional(text), authorName: text, text,
  reply: optional(object({ companion: maskIdentity, text })),
});
const maskOriginal = object({ messageId: text, authorName: text, text, deleted: flag });

const upgradeOperation = { type: 'object', properties: {
  operationId: { ...text, maxLength: 128 },
  phase: { ...text, maxLength: 64 },
  active: { type: 'boolean' },
  updatedAtMs: { type: 'number' },
} } as const;

export const WAVE4_CLOUD_WINDOWS_IPC: readonly HostIpcEntry[] = [
  { ...write, channel: 'cloud-login-window:close',
    params: [{ type: 'object', properties: { generation: int, windowId: { ...docId, optional: true } } }], result: none },
  { ...write, ...slow, channel: 'cloud-login-window:dispatch',
    params: [{ type: 'object', properties: { generation: int, windowId: docId, handle: uuid, action: json } }], result: loginStep },
  { ...write, channel: 'cloud-login-window:end',
    params: [{ type: 'object', properties: { generation: int, windowId: docId, handle: uuid } }], result: none },
  { ...write, ...slow, channel: 'cloud-login-window:open',
    params: [{ type: 'object', properties: { deviceId: device, minGeneration: { ...int, optional: true } } }], result: loginOpen },
  { ...read, ...slow, channel: 'cloud-login-window:poll',
    params: [{ type: 'object', properties: { generation: int, windowId: docId, handle: uuid } }], result: loginStep },
  { ...write, channel: 'cloud-login-window:ready',
    params: [{ type: 'object', properties: { generation: int, windowId: docId } }], result: loginWindowState },
  { ...write, ...slow, channel: 'cloud-login-window:start',
    params: [{ type: 'object', properties: { generation: int, windowId: docId } }], result: loginView },
  { ...write, channel: 'cloud-settings-client:cancel-authorizations', params: [handle], result: none },
  { ...write, channel: 'cloud-settings-client:close', params: [handle], result: none },
  { ...write, channel: 'cloud-settings-client:instance-policy',
    params: [object({ deviceId: device, change: json })], result: json },
  { ...write, channel: 'cloud-settings-client:instance-power',
    params: [object({ deviceId: device, action: { ...text, enum: ['wake', 'sleep'] } })], result: none },
  { ...write, ...slow, channel: 'cloud-settings-client:instance-upgrade',
    params: [{ type: 'object', properties: { deviceId: device, requestId: uuid } }], result: upgradeOperation },
  { ...write, ...slow, channel: 'cloud-settings-client:manage',
    params: [object({ handle: uuid, command: json })], result: json },
  { ...write, channel: 'cloud-settings-client:open', params: [object({ deviceId: device })], result: opened },
  { ...read, ...slow, channel: 'cloud-settings-client:read',
    params: [object({ handle: uuid, domains: { type: 'array', maxItems: 32, items: { ...text, maxLength: 128 } } })],
    result: results },
  { ...read, ...slow, channel: 'cloud-settings-client:receipt',
    params: [object({ handle: uuid, operationId: uuid })], result: json },
  { ...write, ...slow, channel: 'cloud-settings-client:save',
    params: [object({ handle: uuid, change: json })], result: json },
  { ...acceptedWrite, channel: 'maker:chat-server:acceptInvite',
    params: [object({
      link: { ...text, nonBlank: true, maxLength: 2048 },
      clientId: opId,
      mode: optional({ ...text, enum: ['accept', 'request'] }),
      note: optional({ ...text, maxLength: BOT_GROUP_JOIN_REQUEST_NOTE_MAX_CHARS }),
    })],
    result: chatResult({
      groupId: uuid,
      status: optional({ ...text, enum: ['joined', 'pending'] }),
      requestId: optional(text),
      expiresAt: optional({ ...text, nullable: true }),
    }) },
  { ...acceptedWrite, channel: 'maker:chat-server:createInvite',
    params: [object({ groupId: uuid, clientId: opId })],
    result: chatResult({ link: text, expiresAt: { ...text, nullable: true }, reusable: optional(flag), publicAddress: optional(flag) }) },
  { ...acceptedWrite, timeoutMs: 120_000, channel: 'maker:chat-server:manage',
    params: [object({ groupId: uuid, action: manageAction })],
    result: chatResult({
      listState: optional(object({ conversationId: text, hidden: flag, revision: integer })),
      joinRequests: optional(joinRequestPage),
      decidedBy: optional({ ...text, nullable: true }),
      finalStatus: optional(text),
    }) },
  { ...mixedWrite, readWhenAbsent: 'action', channel: 'maker:chat-server:mask',
    params: [object({ groupId: uuid, action: optional(maskAction), operationId: optional(opId) })],
    result: chatResult({ state: maskState }) },
  { ...mixedWrite, readWhenAbsent: 'readIds', channel: 'maker:chat-server:mentions',
    params: [object({ groupId: uuid, history: optional(flag), before: optional({ ...text, maxLength: 30 }),
      readIds: optional({ ...array(uuid), maxItems: 100 }), operationId: optional(opId), originalId: optional(uuid) })],
    result: chatResult({ mentions: array(maskMention), hasMore: flag, original: optional(maskOriginal) }) },
  { ...read, channel: 'maker:chat-server:ownedBots', params: [],
    result: chatResult({ bots: array(object({ actorId: text, botId: optional(text), name: text,
      avatar: optional({ ...text, nullable: true }), homeDeviceId: optional({ ...text, nullable: true }) })) }) },
  { ...acceptedWrite, channel: 'maker:chat-server:react',
    params: [object({ groupId: uuid, messageId: uuid, emoji: { ...text, nonBlank: true, maxLength: 128 }, present: flag })],
    result: chatResult({}) },
  { ...acceptedWrite, channel: 'maker:chat-server:revokeInvite',
    params: [object({ groupId: uuid, link: { ...text, maxLength: 2048 }, clientId: uuid })],
    result: chatResult({ revoked: { ...flag, literal: true } }) },
  { ...read, channel: 'maker:chat-server:status', params: [],
    result: object({ enabled: flag, connected: flag, personalMask: optional(flag) }) },
  { ...mixedWrite, readWhenNotTrue: 'fetch', channel: 'maker:companion-avatar:resolve',
    params: [object({ avatar: { ...text, nonBlank: true, maxLength: 2048 },
      deviceId: optional({ ...text, nullable: true, maxLength: 200 }), fetch: optional(flag) })],
    result: { ...text, nullable: true } },
];
