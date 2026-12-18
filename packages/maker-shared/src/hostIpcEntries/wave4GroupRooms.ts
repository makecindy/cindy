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

export const WAVE4_GROUP_ROOMS_IPC: readonly HostIpcEntry[] = [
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
      inviterName: optional(text), reusable: optional(flag), publicAddress: optional(text) }),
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
      readers: array(object({ ...member, readAt: { ...integer, nullable: true } })) }) }),
  },
  {
    ...write, channel: 'maker:chat-server:reply',
    params: [object({ ...topic, text: { ...text, maxLength: 8000 }, clientId: { ...text, nonBlank: true, maxLength: 160 },
      mentions: object({ all: flag, allBots: optional(flag), botIds: { ...array(text), maxItems: 100 } }),
      quote: optional(object({ messageId: id })), attachments: optional({ ...array(attachment), maxItems: BOT_GROUP_ATTACHMENTS_MAX }) })],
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
