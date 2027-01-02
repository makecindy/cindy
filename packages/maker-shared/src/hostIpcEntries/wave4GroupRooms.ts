import { GROUP_PLUGIN_CARD } from './makerBotGroupOutbox.js';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../botGroupChat.js';
import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const local = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true, documentScope: 'connection',
} as const;
const read = { ...local, access: 'read' } as const;
const write = { ...local, access: 'write', awaitsAcceptedWork: true } as const;
const text = { type: 'string' } as const;
const id = { ...text, nonBlank: true, maxLength: 36 };
const flag = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const integer = { type: 'number', integer: true } as const;
const view = { type: 'json' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema) => ({ type: 'array', items }) as const;
const optional = (schema: HostIpcSchema) => ({ ...schema, optional: true }) as const;
const slowmodeFailure = {
  retryAt: optional(number),
  retryAfterMs: optional(number),
  slowmodeScope: optional({ ...text, enum: ['message', 'topic_post'] }),
} as const;
const result = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({
  type: 'oneOf', variants: [
    object({ ok: { ...flag, literal: true }, ...properties }),
    object({ ok: { ...flag, literal: false }, errorCode: text, ...slowmodeFailure, message: optional(text) }),
  ],
});
const attachment = object({
  id: text, name: text, path: text, ext: optional(text), size: optional(integer), mimeType: text,
  category: { ...text, enum: ['image', 'pdf', 'text', 'office', 'file'] },
  url: optional(text), originalName: optional(text), annotated: optional(flag),
});
const member = { actorId: id, name: { ...text, nullable: true }, formerMember: flag };
const topic = { groupId: id, rootId: id };
const message = { groupId: id, messageId: id };

const plan = { groupId: id, planId: id };
const getOptions = object({
  cacheOnly: optional(flag),
  conversationKind: optional({ ...text, enum: ['direct'] }),
  beforeSequence: optional(integer),
  afterSequence: optional({ ...text, maxLength: 30 }),
  limit: optional(integer),
  sourceMessageIds: optional(array(id)),
  shownShares: optional(array(object({ id, messageId: id, threadRootId: id, sharerId: optional({ ...text, maxLength: 200 }) }))),
  includeHistoricalThreads: optional(flag),
});
const planStep = { ...plan, position: integer };
const planWrite = {
  ...write,
  params: [object(plan)],
  result: { type: 'oneOf', variants: [
    object({ ok: { ...flag, literal: true } }),
    object({ ok: { ...flag, literal: false }, errorCode: text, message: text, ...slowmodeFailure }),
  ] },
} as const;

const replyInput = (withPlugin: boolean) => object({
  ...topic, text: { ...text, maxLength: 8000 }, ...(withPlugin ? { pluginCard: GROUP_PLUGIN_CARD } : {}),
  clientId: { ...text, nonBlank: true, maxLength: 160 },
  mentions: object({ all: flag, allBots: optional(flag), botIds: { ...array(text), maxItems: 100 } }),
  quote: optional(object({ messageId: id })), attachments: optional({ ...array(attachment), maxItems: BOT_GROUP_ATTACHMENTS_MAX }),
  skipRootAuthorInference: optional(flag),
});

const groupResult = (properties: Record<string, HostIpcSchema>): HostIpcSchema => ({
  type: 'oneOf', variants: [
    object({ ok: { ...flag, literal: true }, ...properties }),
    object({ ok: { ...flag, literal: false }, errorCode: text, message: text, ...slowmodeFailure }),
  ],
});
const mutation = groupResult({ folderRepository: optional(object({ repo: text, filled: flag })) });
const choice = (values: string[]) => optional({ ...text, enum: values });
const nullableText = optional({ ...text, nullable: true });

export const WAVE4_GROUP_ROOMS_IPC: readonly HostIpcEntry[] = [
  {
    ...write, channel: 'maker:bot-group:continue', params: [id], result: mutation,
  },
  {
    ...write, channel: 'maker:bot-group:create',
    params: [object({ name: text, botIds: array(id) })], result: groupResult({ groupId: id }),
  },
  { ...write, channel: 'maker:bot-group:delete', params: [id], result: mutation },
  {
    ...read, channel: 'maker:bot-group:get',
    params: [id, optional(getOptions)],
    result: result({ group: view }),
  },
  { ...planWrite, channel: 'maker:bot-group:plan-continue' },
  { ...planWrite, channel: 'maker:bot-group:plan-dismiss' },
  {
    ...planWrite, channel: 'maker:bot-group:plan-edit',
    params: [{ type: 'oneOf', variants: [
      object({ ...planStep, action: { ...text, enum: ['remove'] } }),
      object({ ...planStep, action: { ...text, enum: ['reassign'] }, botId: { ...text, nonBlank: true } }),
      object({ ...planStep, action: { ...text, enum: ['skip'] }, executionId: optional(id) }),
    ] }],
  },
  { ...planWrite, channel: 'maker:bot-group:plan-retry' },
  { ...planWrite, channel: 'maker:bot-group:plan-start' },
  {
    ...write, channel: 'maker:bot-group:set-members',
    params: [object({ groupId: id, botIds: array(id), addOnly: optional(flag) })], result: mutation,
  },
  { ...write, channel: 'maker:bot-group:stop', params: [id, choice(['all'])], result: mutation },
  {
    ...write, channel: 'maker:bot-group:update',
    params: [object({
      groupId: id, expectedRevision: optional(integer), name: optional(text), replyMode: choice(['all', 'mentioned']),
      speakingMode: choice(['auto', 'sequential']), chatMode: choice(['standard', 'topic']),
      topicPostPermission: choice(['all', 'managers']), slowmodeSeconds: optional(integer),
      topicPostSlowmodeSeconds: optional(integer), organizerBotId: optional({ ...id, nullable: true }),
      projectDir: nullableText, repository: nullableText, autoContinue: optional(flag), allowMemberInvites: optional(flag),
      botReplyInThread: optional(flag), allowMemberMentionAll: optional(flag), allowMentionAllBots: optional(flag),
    })],
    result: mutation,
  },
  {
    ...write, channel: 'maker:chat-server:followThread',
    params: [object({ ...topic, following: flag })], result: result({ following: flag }),
  },
  {
    ...read, channel: 'maker:chat-server:listThreads',
    params: [object({ groupId: id, scope: optional({ ...text, enum: ['mine', 'all'] }),
      before: optional({ ...text, maxLength: 30 }), limit: optional(integer), query: optional({ ...text, maxLength: 200 }) })],
    result: result({ threads: array(view), hasMore: flag, nextBefore: { ...text, nullable: true } }),
  },
  {
    ...read, channel: 'maker:chat-server:previewInvite',
    params: [object({ link: { ...text, nonBlank: true } })],
    result: result({ groupId: id, name: text, expiresAt: { ...text, nullable: true }, joined: flag,
      inviterName: optional(text), reusable: optional(flag), publicAddress: optional(text),
      joinScope: optional({ ...text, enum: ['any', 'org_only'] }),
      joinVerification: optional({ ...text, enum: ['open', 'external_approval', 'approval_required', 'closed'] }),
      requiresApproval: optional(flag),
      orgName: optional({ ...text, nullable: true }),
      externalNotice: optional(flag),
      pendingRequest: optional({
        type: 'object', nullable: true,
        properties: {
          id: text,
          status: { ...text, enum: ['pending'] },
          note: optional({ ...text, nullable: true }),
          createdAt: text,
          expiresAt: { ...text, nullable: true },
        },
      }),
    }),
  },
  {
    ...read, channel: 'maker:chat-server:reactors',
    params: [object({ ...message, emoji: { ...text, nonBlank: true, maxLength: 128 } })],
    result: result({ reactors: array(object({ ...member, isSelf: flag })) }),
  },
  {
    ...read, channel: 'maker:chat-server:reactors-page',
    params: [object({ ...message, emoji: { ...text, nonBlank: true, maxLength: 128 } })],
    result: result({ reactors: array(object({ ...member, isSelf: flag })) }),
  },
  {
    ...read, channel: 'maker:chat-server:readers',
    params: [object(message)],
    result: result({ readers: object({ messageId: id, eligibleCount: integer, readCount: integer, listed: flag,
      readers: array(object({ ...member, readAt: { ...integer, nullable: true } })),
      relevant: optional(object({
        readers: array(object({ ...member, readAt: { ...integer, nullable: true } })),
        unread: array(object({ ...member, readAt: { ...integer, nullable: true } })),
        truncated: optional(flag),
      })) }) }),
  },
  {
    ...write, channel: 'maker:chat-server:reply', params: [replyInput(false)],
    result: result({ messageId: id }),
  },
  {
    ...write, channel: 'maker:chat-server:reply:v2', params: [replyInput(true)],
    result: result({ messageId: id }),
  },
  {
    ...write, channel: 'maker:chat-server:shareToMain',
    params: [object(message)], result: result({ messageId: { ...id, nullable: true }, alreadyShared: flag }),
  },
  {
    ...write, channel: 'maker:chat-server:thread',
    params: [object({ ...topic, before: optional(integer), sourceMessageIds: optional(array(id)), markRead: optional(flag) })],
    result: result({ root: view, replies: array(view), hasMore: flag, pageOldestSequence: optional(integer),
      pageNewestSequence: optional(integer), historyRevision: optional(text), messageUpdates: optional(array(view)),
      executionFailures: optional(array(view)), readBefore: optional(integer), following: optional(flag) }),
  },
];
