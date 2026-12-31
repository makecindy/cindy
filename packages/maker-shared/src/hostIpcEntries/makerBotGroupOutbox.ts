import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const OWNER: HostIpcSchema = {
  type: 'object',
  properties: {
    dataOwnerId: { type: 'string', nullable: true },
    generation: { type: 'number', integer: true },
  },
};
const IDENTIFIER: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 200 };
const REVISION: HostIpcSchema = { type: 'number', integer: true };
const EXECUTION: HostIpcSchema = {
  type: 'object',
  properties: {
    owner: OWNER,
    instanceId: IDENTIFIER,
    groupId: IDENTIFIER,
    clientId: IDENTIFIER,
    entryRevision: { type: 'number', integer: true },
    claimToken: IDENTIFIER,
  },
};
const ENTRY: HostIpcSchema = { type: 'json' };
const ENTRY_ID: HostIpcSchema = {
  type: 'object',
  properties: {
    groupId: IDENTIFIER,
    clientId: IDENTIFIER,
    entryRevision: { type: 'number', integer: true },
  },
};
const OUTBOX_COMMAND: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['snapshot'] }, known: { type: 'object', optional: true, properties: {
      instanceId: IDENTIFIER, revision: { type: 'number', integer: true },
    } } } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['enqueue'] }, entry: ENTRY, enqueueOperationId: IDENTIFIER, editSource: { type: 'json', optional: true } } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['claim'] }, groupId: IDENTIFIER, clientId: IDENTIFIER, entryRevision: { type: 'number', integer: true, optional: true } } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['prepared'] }, execution: EXECUTION, prepared: { type: 'array', items: ENTRY, maxItems: 32 }, attachments: { type: 'array', items: ENTRY, maxItems: 32 } } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['fail'] }, execution: EXECUTION, errorKey: { type: 'string', maxLength: 200 }, retryable: { type: 'boolean' } } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['retry'] }, ...ENTRY_ID.properties } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['edit'] }, ...ENTRY_ID.properties, operationId: IDENTIFIER } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['remove'] }, ...ENTRY_ID.properties } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['release'] } } },
  ],
};
const LEGACY_OUTBOX: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['list'] } } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['put'] }, entry: ENTRY } },
    { type: 'object', properties: { owner: OWNER, action: { type: 'string', enum: ['remove'] }, groupId: IDENTIFIER, clientId: IDENTIFIER } },
  ],
};
export const GROUP_PLUGIN_CARD: HostIpcSchema = {
  type: 'object', properties: {
    type: { type: 'string', enum: ['card'] },
    namespace: { type: 'string', enum: ['cindy.plugin'] },
    schemaRevision: { type: 'number', integer: true },
    data: { type: 'object', properties: { pluginId: IDENTIFIER, scope: { type: 'string', enum: ['public', 'organization'] } } },
    fallback: { type: 'string', nonBlank: true, maxLength: 4000 },
  },
};
const sendInput = (withPlugin: boolean): HostIpcSchema => ({
  type: 'object',
  properties: {
    conversationKind: { type: 'string', enum: ['direct'], optional: true },
    groupId: IDENTIFIER,
    text: { type: 'string', maxLength: 8000 },
    ...(withPlugin ? { pluginCard: GROUP_PLUGIN_CARD, title: { type: 'string', maxLength: 400, nullable: true, optional: true } as const } : {}),
    mentions: { type: 'object', properties: {
      all: { type: 'boolean' },
      allBots: { type: 'boolean', optional: true },
      botIds: { type: 'array', items: IDENTIFIER, maxItems: 200 },
    } },
    clientId: IDENTIFIER,
    division: { type: 'boolean', optional: true },
    attachments: { type: 'array', items: ENTRY, maxItems: 32, optional: true },
    quote: { type: 'object', properties: { messageId: IDENTIFIER }, optional: true },
  },
});
const SEND_RESULT: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    { type: 'object', properties: { ok: { type: 'boolean', literal: true }, messageId: IDENTIFIER } },
    { type: 'object', properties: {
      ok: { type: 'boolean', literal: false }, errorCode: { type: 'string', nonBlank: true }, message: { type: 'string' },
      retryAt: { type: 'number', integer: true, optional: true }, postRateLimited: { type: 'boolean', literal: true, optional: true },
    } },
  ],
};
const OUTBOX_RESULT: HostIpcSchema = {
  type: 'oneOf',
  variants: [
    { type: 'array', items: ENTRY },
    { type: 'object', properties: {
      ok: { type: 'boolean', literal: true }, owner: OWNER, instanceId: IDENTIFIER, revision: REVISION,
      entries: { type: 'array', items: ENTRY }, removed: { type: 'array', items: { type: 'object', properties: { groupId: IDENTIFIER, clientId: IDENTIFIER } }, optional: true },
      entry: { ...ENTRY, optional: true }, execution: { ...EXECUTION, optional: true }, legacyNeedsExplicitSubmit: { type: 'boolean', literal: true, optional: true }, accepted: { type: 'boolean', literal: true, optional: true }, unchanged: { type: 'boolean', literal: true, optional: true },
    } },
  ],
};

export const MAKER_BOT_GROUP_OUTBOX_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:bot-group:outbox', contractVersion: 1, audience: ['local'], access: 'write',
    readActions: ['list'], sender: 'trusted-app-renderer',
    params: [LEGACY_OUTBOX], result: OUTBOX_RESULT,
  },
  {
    channel: 'maker:bot-group:outbox-command', contractVersion: 1, audience: ['local'], access: 'write',
    readActions: ['snapshot'], sender: 'trusted-app-renderer',
    params: [OUTBOX_COMMAND], result: OUTBOX_RESULT,
  },
  {
    channel: 'maker:bot-group:send', contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
    params: [sendInput(false), { ...EXECUTION, optional: true }], result: SEND_RESULT,
  },
  {
    channel: 'maker:bot-group:send:v2', contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
    params: [sendInput(true), { ...EXECUTION, optional: true }], result: SEND_RESULT,
  },
];
