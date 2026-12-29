import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const flag = { type: 'boolean' } as const;
const optionalText = { ...text, optional: true } as const;
const optionalNumber = { ...number, optional: true } as const;
const optionalFlag = { ...flag, optional: true } as const;
const nullableText = { ...text, nullable: true } as const;
const optionalNullableText = { ...nullableText, optional: true } as const;
const nullOnly = { ...nullableText, enum: [] } as const;

const MEMBER = {
  type: 'object',
  properties: {
    botId: text,
    actorId: text,
    actorKind: { ...text, enum: ['human', 'bot', 'integration'] },
    name: text,
    displayName: text,
    nickname: nullableText,
    orgName: optionalText,
    department: optionalText,
    departmentPath: optionalText,
    external: optionalFlag,
    showOrgName: optionalFlag,
    role: { ...text, enum: ['owner', 'admin', 'member', 'guest'] },
    isSelf: flag,
    isOwned: flag,
    assistant: optionalFlag,
    ownerActorId: optionalText,
    ownerName: optionalText,
    homeDeviceId: optionalNullableText,
    guestAccess: { ...optionalText, enum: ['none', 'chat', 'tools'] },
    accessRevision: { ...number, optional: true },
    avatarUrl: nullableText,
    groupAvatar: optionalNullableText,
    defaultAvatarUrl: optionalNullableText,
    avatar: text,
    avatarColor: text,
    status: text,
  },
} as const satisfies HostIpcSchema;

const LAST_MESSAGE = {
  type: 'object',
  nullable: true,
  properties: {
    messageId: text,
    threadRootId: nullableText,
    isSelf: flag,
    authorKind: text,
    authorName: text,
    noticeCode: optionalNullableText,
    preview: text,
    createdAt: number,
    threadShare: optionalFlag,
    task: optionalFlag,
  },
} as const satisfies HostIpcSchema;

const group = (extended: boolean): HostIpcSchema => ({
  type: 'object',
  properties: {
    conversationKind: { ...text, enum: ['group'] },
    serverBacked: flag,
    supportsPersonalMentionHistory: flag,
    supportsGroupLeave: flag,
    supportsDissolve: flag,
    supportsListRemoval: flag,
    supportsMemberAvatar: flag,
    supportsGroupAvatar: optionalFlag,
    avatarUrl: optionalText,
    supportsMessageReaders: optionalFlag,
    supportsNotificationSettings: flag,
    notificationMode: { ...optionalText, enum: ['all', 'mentions', 'none'] },
    notificationModeInherited: optionalFlag,
    supportsMemberInvites: flag,
    allowMemberInvites: flag,
    supportsMemberMentionAll: flag,
    allowMemberMentionAll: flag,
    supportsMentionAudiences: flag,
    allowMentionAllBots: flag,
    dissolvedAt: nullableText,
    archived: flag,
    selfActorId: text,
    topic: text,
    description: text,
    revision: number,
    canInvite: flag,
    publicAddress: optionalText,
    independentReplies: optionalFlag,
    id: text,
    name: text,
    orgName: optionalText,
    external: optionalFlag,
    replyMode: { ...text, enum: ['all', 'mentioned'] },
    speakingMode: { ...text, enum: ['auto', 'sequential'] },
    members: { type: 'array', items: MEMBER },
    organizerBotId: nullableText,
    supportsGroupAssistant: optionalFlag,
    assistantEnabled: optionalFlag,
    supportsBotReplyInThread: optionalFlag,
    botReplyInThread: optionalFlag,
    supportsTopicMode: optionalFlag,
    chatMode: { ...optionalText, enum: ['standard', 'topic'] },
    topicPostPermission: { ...optionalText, enum: ['all', 'managers'] },
    chatModeChangedSeq: optionalNullableText,
    supportsMessageDelete: optionalFlag,
    supportsSlowmode: optionalFlag,
    slowmodeSeconds: optionalNumber,
    topicPostSlowmodeSeconds: optionalNumber,
    supportsTopicLock: optionalFlag,
    supportsTopicRename: optionalFlag,
    supportsJoinControl: optionalFlag,
    joinScope: { ...optionalText, enum: ['any', 'org_only'] },
    joinVerification: { ...optionalText, enum: ['open', 'external_approval', 'approval_required', 'closed'] },
    memberInvitePermission: { ...optionalText, enum: ['managers_only', 'org_members', 'all_members'] },
    botInvitePermission: { ...optionalText, enum: ['managers_only', 'org_members', 'all_members'] },
    canInviteBots: optionalFlag,
    pendingJoinRequestCount: optionalNumber,
    orgPolicyLocks: {
      type: 'object', optional: true,
      properties: {
        joinScope: { ...optionalText, enum: ['org_only'] },
        minExternalVerification: { ...optionalText, enum: ['external_approval', 'approval_required'] },
        disallowPublicAddress: optionalFlag,
      },
    },
    lastMessage: LAST_MESSAGE,
    lastReplyAt: number,
    ...(extended ? {
      incomingMessageIds: { type: 'array', items: text, optional: true },
      unreadEventsTruncated: optionalFlag,
      unreadReadPositions: { type: 'array', optional: true, items: { type: 'object',
        properties: { root: text, seq: text } } },
      unreadEvents: { type: 'array', optional: true, items: { type: 'object',
        properties: { id: text, seq: optionalText, root: text, mentioned: flag, listed: flag } } },
    } : {}),
    incomingMessageTimes: { type: 'array', items: text },
    serverUnread: {
      type: 'object', optional: true, properties: { count: number, mentioned: flag },
    },
    createdAt: number,
    updatedAt: number,
    teammateActivity: { type: 'object', optional: true, properties: { phase: text } },
    assistantSessionIds: { type: 'array', items: text, optional: true },
    projectDir: nullOnly,
    speakingBotIds: { type: 'array', items: text, maxItems: 0 },
    planningBotId: nullOnly,
    openPlan: nullOnly,
  },
});

const listGroups = (extended: boolean): HostIpcEntry => ({
  channel: extended ? 'maker:bot-group:list:v2' : 'maker:bot-group:list',
  contractVersion: extended ? 2 : 1,
  audience: ['local'],
  access: 'read',
  sender: 'trusted-app-renderer',
  timeoutMs: 240_000,
  params: [],
  result: {
    type: 'oneOf',
    variants: [
      {
        type: 'object',
        properties: {
          ok: { ...flag, literal: true },
          groups: { type: 'array', items: group(extended) },
        },
      },
      {
        type: 'object',
        properties: {
          ok: { ...flag, literal: false },
          errorCode: text,
          message: text,
          retryAt: { ...number, optional: true },
          retryAfterMs: optionalNumber,
          slowmodeScope: { ...optionalText, enum: ['message', 'topic_post'] },
        },
      },
    ],
  },
});

export const BOT_DIRECTORY_IPC: readonly HostIpcEntry[] = [
  listGroups(false),
  listGroups(true),
  {
    channel: 'maker:chat-server:hiddenGroups', contractVersion: 1, nativeOnly: true,
    audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
    readActionField: 'type', readActions: ['list'], awaitsAcceptedWork: 'write',
    params: [{ type: 'oneOf', variants: [
      { type: 'object', properties: { type: { ...text, enum: ['list'] } } },
      { type: 'object', properties: { type: { ...text, enum: ['restore'] }, id: text, revision: { ...number, integer: true } } },
    ] }],
    result: { type: 'oneOf', variants: [
      { type: 'object', properties: { ok: { ...flag, literal: true }, groups: { type: 'array', items: {
        type: 'object', properties: { id: text, name: text, revision: { ...number, integer: true } },
      } } } },
      { type: 'object', properties: { ok: { ...flag, literal: false }, errorCode: text, retryAt: { ...number, optional: true } } },
    ] },
  },
];
